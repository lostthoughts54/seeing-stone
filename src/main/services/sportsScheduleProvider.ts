import { z } from "zod";
import { sportsEventSchema, sportsLocalDay, type SportsEvent, type SportsLeague } from "../../shared/sports";
import { AppError } from "./errors";

export interface SportsScheduleProvider {
  fetchDay(key: string, league: SportsLeague, day: string, timeZone: string): Promise<SportsScheduleDay>;
}

export interface SportsScheduleDay { events: SportsEvent[]; removedIds: string[]; partial: boolean }

const team = z.object({ name: z.string(), short_name: z.string().nullish() });
const match = z.object({
  id: z.string(), sport: z.literal("american_football"), league: z.string(),
  home: team, away: team,
  kickoff_utc: z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
  status: z.enum(["scheduled", "live", "in_progress", "finished", "postponed", "cancelled", "suspended"]),
  time_precision: z.string().nullish(),
  broadcast: z.string().nullish(),
});
const envelope = z.object({ data: z.array(z.unknown()).max(200), error: z.null().optional() });
const apiOrigin = "https://api.bigballsdata.com";
const pageSize = 200;
const responseLimit = 2 * 1024 * 1024;
const nationalCable = /^(?:ESPN|ESPN2|ESPNU|FS1|FS2|SEC Network|ACC Network|Big Ten Network|CBS Sports Network|NFL Network)$/i;
const leagueNames: Record<SportsLeague, readonly string[]> = {
  ncaaf: ["ncaaf", "ncaa football", "ncaa division i fbs", "ncaa division 1 football", "college football", "fbs"],
  nfl: ["nfl", "national football league"],
};

export class SportsFeedRateLimit extends AppError {
  constructor(readonly retryMs: number) {
    super("SPORTS_FEED_RATE_LIMITED", "The schedule feed is rate-limited. Existing games are still available.", 429);
  }
}

function retryDelay(value: string | null): number {
  const seconds = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? "") - Date.now();
  return Number.isFinite(seconds) ? Math.min(86_400_000, Math.max(60_000, seconds)) : 60_000;
}

export function sportsTeamAliases(name: string, shortName: string | null | undefined, league: SportsLeague): string[] | undefined {
  const candidates = [shortName?.trim() ?? ""];
  if (league === "ncaaf") candidates.unshift(name.replace(/ (?:Crimson Tide|Fighting Irish|Nittany Lions|Sun Devils|Demon Deacons|Red Raiders|Tar Heels|Yellow Jackets|Bulldogs|Bears|Cougars|Huskies|Wildcats|Tigers|Gators|Seminoles|Sooners|Longhorns|Buckeyes|Wolverines|Ducks|Bruins|Trojans|Buffaloes|Commodores|Volunteers|Hokies|Terrapins|Broncos|Cavaliers)$/i, ""));
  const valid = [...new Set(candidates.filter(alias => alias && alias !== name && alias.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(alias)))];
  return valid.length ? valid : undefined;
}

export function sportsBroadcasts(value: string | null | undefined): SportsEvent["broadcasts"] {
  if (!value || /^(?:tbd|tba|n\/a|n\.a\.|unknown)$/i.test(value.trim())) return [];
  const uncertain = /\bor\b/i.test(value);
  return [...new Set(value.split(/\s*(?:[,;/|]|\s+or\s+)\s*/i).map(item => item.trim()).filter(item => item
    && item.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(item) && !/^(?:tbd|tba|n\/a|n\.a\.|unknown)$/i.test(item)))].slice(0, 8)
    .map(network => ({ network, coverage: !uncertain && nationalCable.test(network) ? "national" : "unknown" }));
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > responseLimit) throw new Error("Invalid response size");
  const reader = response.body.getReader();
  try {
    const text = new TextDecoder();
    let size = 0;
    let body = "";
    for (;;) {
      const result = await reader.read();
      if (result.done) return JSON.parse(body + text.decode());
      size += result.value.byteLength;
      if (size > responseLimit) throw new Error("Invalid response size");
      body += text.decode(result.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class BigBallsSportsScheduleProvider implements SportsScheduleProvider {
  constructor(private readonly request: typeof fetch = fetch) {}

  async fetchDay(key: string, league: SportsLeague, day: string, timeZone: string): Promise<SportsScheduleDay> {
    const events = new Map<string, SportsEvent>();
    const removed = new Set<string>();
    let partial = false;
    for (let offset = 0; offset < pageSize * 2; offset += pageSize) {
      const rows = await this.fetchPage(key, league, day, timeZone, offset);
      for (const value of rows) {
        const parsed = match.safeParse(value);
        if (!parsed.success || !leagueNames[league].includes(parsed.data.league.trim().toLowerCase())) { partial = true; continue; }
        const row = parsed.data;
        const id = `bbs:${row.id}`;
        if (["postponed", "cancelled", "suspended"].includes(row.status)) { removed.add(id); continue; }
        if (row.time_precision === "date" || sportsLocalDay(Date.parse(row.kickoff_utc), timeZone) !== day) { partial = true; continue; }
        const event = sportsEventSchema.safeParse({
          id, league, away: row.away.name, home: row.home.name,
          awayAliases: sportsTeamAliases(row.away.name, row.away.short_name, league), homeAliases: sportsTeamAliases(row.home.name, row.home.short_name, league),
          startUtc: new Date(row.kickoff_utc).toISOString(), broadcasts: sportsBroadcasts(row.broadcast),
        });
        if (event.success && !events.has(event.data.id)) events.set(event.data.id, event.data);
        else partial = true;
      }
      if (rows.length < pageSize) return { events: [...events.values()], removedIds: [...removed], partial };
    }
    return { events: [...events.values()], removedIds: [...removed], partial: true };
  }

  private async fetchPage(key: string, league: SportsLeague, day: string, timeZone: string, offset: number): Promise<unknown[]> {
    const url = new URL("/v1/matches", apiOrigin);
    url.search = new URLSearchParams({ sport: "american_football", league, date: day, tz: timeZone, limit: String(pageSize), offset: String(offset) }).toString();
    try {
      const response = await this.request(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(6500) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401) throw new AppError("SPORTS_FEED_KEY_REJECTED", "The schedule feed rejected the API key.", 401);
        if (response.status === 403) throw new AppError("SPORTS_FEED_ACCESS", "Enable American Football on your schedule feed account.", 403);
        if (response.status === 429) throw new SportsFeedRateLimit(retryDelay(response.headers.get("retry-after")));
        throw new Error("Unexpected status");
      }
      return envelope.parse(await readResponse(response)).data;
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Transport errors or upstream bodies can contain private request material.
      throw new AppError("SPORTS_FEED_UNAVAILABLE", "The schedule feed could not be reached or returned invalid data.", 502);
    }
  }
}
