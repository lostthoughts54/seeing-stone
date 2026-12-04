import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { SaxesParser } from "saxes";
import { normalizeLiveTvSearchText } from "../../shared/liveTvSearch";
import { sportsEventSchema, sportsGuideUrlSchema, type SportsEvent, type SportsLeague } from "../../shared/sports";
import { AppError } from "./errors";
import { sportsBroadcasts, sportsTeamAliases } from "./sportsScheduleProvider";
import { xmltvTime } from "./xmltvTime";

const decompress = promisify(gunzip);
const compressedLimit = 1_000_000;
const documentLimit = 12 * 1024 * 1024;

export interface SportsGuideSnapshot { events: SportsEvent[]; compressedXml: string }

type Programme = { league: SportsLeague; start: string; title: string; description: string };
function eventFromProgramme(programme: Programme): SportsEvent | null {
  const marker = /\[(NFL|NCAAF)\]/i.exec(programme.title);
  if (marker?.[1].toLowerCase() !== programme.league || !/(?:Z|[+-]\d{4})$/.test(programme.start)) return null;
  const kickoff = xmltvTime(programme.start);
  if (!Number.isFinite(kickoff)) return null;
  const title = programme.title.replace(/\[(?:NFL|NCAAF)\]|\p{Extended_Pictographic}|[\uFE0F\u200D]/giu, " ").replace(/\s+/g, " ").trim();
  const teams = title.split(/\s+(?:at|vs\.?|versus)\s+/i);
  if (teams.length !== 2 || /\b(?:replay|highlights|pregame|postgame|encore)\b/i.test(title)) return null;
  const [away, home] = teams.map(value => value.trim());
  const normalized = [away, home].map(normalizeLiveTvSearchText);
  if (normalized.some(value => !value) || normalized[0] === normalized[1]) return null;
  const hash = createHash("sha256").update(JSON.stringify([programme.league, kickoff, ...normalized])).digest("hex");
  const network = /\bTV:\s*([^\r\n]+)$/i.exec(programme.description)?.[1].trim().replace(/\.$/, "");
  const result = sportsEventSchema.safeParse({
    id: `epgtalk:${hash}`, league: programme.league, away, home,
    awayAliases: sportsTeamAliases(away, null, programme.league), homeAliases: sportsTeamAliases(home, null, programme.league),
    startUtc: new Date(kickoff).toISOString(), broadcasts: sportsBroadcasts(network),
  });
  return result.success ? result.data : null;
}

async function parseGuide(xml: string): Promise<SportsEvent[]> {
  const parser = new SaxesParser({ xmlns: false });
  const events = new Map<string, SportsEvent>();
  let root = false;
  let depth = 0;
  let programme: Programme | undefined;
  let field: "title" | "description" | undefined;

  parser.on("doctype", value => { if (/\[|ENTITY/i.test(value)) throw new Error("Unsupported XMLTV doctype"); });
  parser.on("opentag", tag => {
    depth += 1;
    if (depth > 32 || (depth === 1 && tag.name !== "tv")) throw new Error("Invalid XMLTV structure");
    if (depth === 1) root = true;
    if (depth === 2 && tag.name === "programme") {
      const suffix = /\.(nfl|ncaaf)$/i.exec(tag.attributes.channel ?? "")?.[1].toLowerCase();
      if (suffix === "nfl" || suffix === "ncaaf") programme = { league: suffix, start: (tag.attributes.start ?? "").trim(), title: "", description: "" };
    }
    if (depth === 3 && programme) {
      if (tag.name === "title" && !programme.title) field = "title";
      if (tag.name === "desc" && !programme.description) field = "description";
    }
  });
  const append = (text: string) => {
    if (programme && field) programme[field] = (programme[field] + text).slice(0, 2048);
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (depth === 3) field = undefined;
    if (depth === 2 && programme) {
      const event = eventFromProgramme(programme);
      programme = undefined;
      if (event) {
        const previous = events.get(event.id);
        if (!previous || event.broadcasts.length > previous.broadcasts.length) events.set(event.id, event);
        if (events.size > 400) throw new Error("Too many football events in the guide");
      }
    }
    depth -= 1;
  });
  for (let offset = 0; offset < xml.length; offset += 131_072) {
    parser.write(xml.slice(offset, offset + 131_072));
    if (offset) await setImmediate();
  }
  parser.close();
  if (!root) throw new Error("Missing XMLTV root");
  return [...events.values()];
}

export class SportsGuideProvider {
  constructor(private readonly request: typeof fetch = fetch) {}

  async fetchGuide(url: string): Promise<SportsGuideSnapshot> {
    const address = sportsGuideUrlSchema.parse(url);
    try {
      const response = await this.request(address, { redirect: "error", signal: AbortSignal.timeout(12_000) });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > compressedLimit) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("Guide download rejected");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > compressedLimit) throw new Error("Guide download is too large");
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      const compressed = Buffer.concat(chunks);
      const xml = await decompress(compressed, { maxOutputLength: documentLimit });
      return { events: await parseGuide(xml.toString("utf8")), compressedXml: compressed.toString("base64") };
    } catch {
      throw new AppError("SPORTS_GUIDE_FEED_UNAVAILABLE", "EPGTalk’s sports guide could not be loaded.", 502);
    }
  }
}
