import { isIptvProviderHeading } from "../../shared/iptv";
import { normalizeLiveTvSearchText } from "../../shared/liveTvSearch";
import type { SportsChannelMatch, SportsEvent } from "../../shared/sports";

const minute = 60_000;
const networks: Readonly<Record<string, readonly string[]>> = {
  fox: ["fox"],
  abc: ["abc"],
  cbs: ["cbs"],
  nbc: ["nbc"],
  espn: ["espn"],
  espn2: ["espn2", "espn 2"],
  espnu: ["espnu", "espn u"],
  fs1: ["fs1", "fox sports 1"],
  fs2: ["fs2", "fox sports 2"],
  btn: ["btn", "big ten network"],
  "sec-network": ["sec network", "secn"],
  "acc-network": ["acc network", "accn"],
  "cbs-sports-network": ["cbs sports network", "cbssn"],
  "nfl-network": ["nfl network", "nfln"],
};
const networkIds = new Map(Object.entries(networks).flatMap(([id, names]) => names.map(name => [name, id] as const)));

interface Affiliate {
  network: string;
  callSign: string;
  mainSubchannel: string;
  names?: readonly string[];
  region?: string;
}

// Texas ABC affiliates: abc.com/news/772f26fa-f669-43b8-9ddc-681a307c421b/category/1139349.
const texasAbc = [
  ["ktxs", "12.1", "abilene"], ["kvii", "7.1", "amarillo"], ["kvue", "24.1", "austin"],
  ["kbmt", "12.1", "beaumont"], ["kiii", "3.1", "corpus christi"], ["wfaa", "8.1", "dallas"],
  ["kvia", "7.1", "el paso"], ["ktrk", "13.1", "houston"], ["kamc", "28.1", "lubbock"],
  ["kmid", "2.1", "midland"], ["ksat", "12.1", "san antonio"], ["kltv", "7.1", "tyler"],
  ["kavu", "25.1", "victoria"], ["kxxv", "25.1", "waco"], ["krgv", "5.1", "weslaco"],
];

// FOX station sources: fox5atlanta.com/about-us and lockwoodbroadcast.com/category/job-postings/.
// New York station sources: abc7ny.com/about/, cbsnews.com/newyork/cbs2/ and nbcnewyork.com/contact-us/.
const affiliates: readonly Affiliate[] = [
  { network: "fox", callSign: "waga", mainSubchannel: "5.1", names: ["fox atlanta", "fox 5 atlanta"] },
  { network: "fox", callSign: "wdfx", mainSubchannel: "34.1", names: ["fox dothan", "fox 34 dothan"] },
  { network: "abc", callSign: "wabc", mainSubchannel: "7.1", names: ["abc new york", "abc 7 new york", "abc 7 ny"] },
  { network: "cbs", callSign: "wcbs", mainSubchannel: "2.1", names: ["cbs new york", "cbs 2 new york", "cbs 2 ny"] },
  { network: "nbc", callSign: "wnbc", mainSubchannel: "4.1", names: ["nbc new york", "nbc 4 new york", "nbc 4 ny"] },
  ...texasAbc.map(([callSign, mainSubchannel, market]) => ({
    network: "abc", callSign, mainSubchannel, region: "Texas", names: [`abc ${market}`, `abc ${mainSubchannel.split(".")[0]} ${market}`],
  })),
];
const affiliatesByCall = new Map(affiliates.map(station => [station.callSign, station]));
const affiliatesByName = new Map(affiliates.flatMap(station => (station.names ?? []).map(alias => [alias, station] as const)));
const markets = new Set(["atlanta", "bay area", "birmingham", "boston", "chicago", "dallas", "dothan", "denver", "detroit", "fresno", "houston", "las vegas", "los angeles", "miami", "minneapolis", "new york", "north carolina", "philadelphia", "phoenix", "san diego", "san francisco", "seattle", "tampa", "washington dc"]);
const states: Readonly<Record<string, string>> = {
  ak: "Alaska", al: "Alabama", ar: "Arkansas", az: "Arizona", ca: "California", co: "Colorado", ct: "Connecticut", dc: "District of Columbia",
  de: "Delaware", fl: "Florida", ga: "Georgia", hi: "Hawaii", ia: "Iowa", id: "Idaho", il: "Illinois", in: "Indiana", ks: "Kansas",
  ky: "Kentucky", la: "Louisiana", ma: "Massachusetts", md: "Maryland", me: "Maine", mi: "Michigan", mn: "Minnesota", mo: "Missouri",
  ms: "Mississippi", mt: "Montana", nc: "North Carolina", nd: "North Dakota", ne: "Nebraska", nh: "New Hampshire", nj: "New Jersey",
  nm: "New Mexico", nv: "Nevada", ny: "New York", oh: "Ohio", ok: "Oklahoma", or: "Oregon", pa: "Pennsylvania", ri: "Rhode Island",
  sc: "South Carolina", sd: "South Dakota", tn: "Tennessee", tx: "Texas", ut: "Utah", va: "Virginia", vt: "Vermont", wa: "Washington",
  wi: "Wisconsin", wv: "West Virginia", wy: "Wyoming",
};
const otherFeed = /\b(?:news|business|sports|deportes|weather|movies|buzzr|decades|localish|radio|replay|highlights)\b/;
const marketCallSign = /\([kw][a-z]{2,3}(?:[-.](?:tv|ld|dt|cd|d?[2-9]))?\s*\)/i;

function networkId(value: string): string | undefined {
  // A plus sign distinguishes linear outlets from streaming/alternate brands.
  if (value.includes("+")) return undefined;
  return networkIds.get(normalizeLiveTvSearchText(value));
}

export function sportsChannelQueries(event: SportsEvent): string[] {
  const queries = new Set<string>();
  for (const { network } of event.broadcasts) {
    const id = networkId(network);
    if (!id) continue;
    for (const name of networks[id]) queries.add(name);
    for (const station of affiliates) if (station.network === id) queries.add(station.callSign);
  }
  return [...queries];
}

function stationLabel(rawName: string): { name: string; label: string } | undefined {
  if (isIptvProviderHeading(rawName) || rawName.includes("+")) return undefined;
  const prefix = /^\s*([a-z][a-z -]*)\s*\|/i.exec(rawName)
    ?? /^\s*(US|USA|CA|CAN|UK|GB|MX|AU|FR|ES|DE|BR|AR|LAT)\s*:/i.exec(rawName);
  const tag = prefix?.[1].trim().toLowerCase() ?? "";
  const isPack = /^(?:usa?|prime|tv)$/.test(tag);
  if (tag && !isPack && !affiliatesByCall.has(tag) && !networkIds.has(tag)) return undefined;
  const name = isPack ? rawName.slice(prefix?.[0].length) : rawName;
  const label = normalizeLiveTvSearchText(name).replace(/^(?:us|usa) /, "")
    .replace(/^([1-9]\d?)(abc|fox|cbs|nbc)\b/, "$2 $1").replace(/^(abc|fox|cbs|nbc)(?=[1-9]\d?\b)/, "$1 ")
    .replace(/(?: (?:raw|city|4k|uhd|fhd|hd|sd|2160p|1080p|720p|60fps))+$/, "");
  return { name, label };
}

function findAffiliate(label: string): Affiliate | undefined {
  const exact = affiliatesByName.get(label);
  if (exact) return exact;
  const words = label.split(" ");
  for (const word of words) {
    const station = affiliatesByCall.get(word);
    if (station && (words.includes(station.network) || words[0] === word)) return station;
  }
  return undefined;
}

function stationRegion(name: string, label: string): string | undefined {
  const explicit = /,\s*([a-z]{2})(?=\s+[kw][a-z]{2,3}\b|\s*$)/i.exec(name)?.[1];
  const trailing = /\b([a-z]{2})(?: [kw][a-z]{2,3}(?: (?:d?[2-9]|tv|ld|dt|cd))?)?$/.exec(label)?.[1];
  return states[(explicit ?? trailing ?? "").toLowerCase()];
}

export function sportsChannelRegion(rawName: string): string | undefined {
  const station = stationLabel(rawName);
  if (!station) return undefined;
  return stationRegion(station.name, station.label) ?? findAffiliate(station.label)?.region;
}

function channelNetwork(rawName: string): { id: string; alternate: boolean } | undefined {
  const station = stationLabel(rawName);
  if (!station) return undefined;
  const { name, label } = station;
  const direct = networkId(label);
  if (direct) return { id: direct, alternate: false };
  if (/^(?:fox|abc|cbs|nbc|espn|fs1|fs2) (?:east|west)$/.test(label)) {
    return { id: label.split(" ")[0], alternate: true };
  }
  if (otherFeed.test(label)) return undefined;
  const subchannel = /\b\d{1,2}\.\d\b/.exec(name)?.[0];
  const affiliate = findAffiliate(label);
  if (affiliate) {
    if ((subchannel && subchannel !== affiliate.mainSubchannel) || /\b[kw][a-z]{2,3}(?:[.-]d?)[2-9]\b/i.test(name)) return undefined;
    return { id: affiliate.network, alternate: false };
  }
  const brandedMarket = /^(fox|abc|cbs|nbc) (?:\d+ )?(.+)$/.exec(label);
  if (brandedMarket && (markets.has(brandedMarket[2]) || marketCallSign.test(name) || stationRegion(name, label))) {
    return { id: brandedMarket[1], alternate: true };
  }
  const marketBeforeBrand = /^[a-z .'-]+,\s*[a-z]{2}\s+[kw][a-z]{2,3}(?:-d[2-9])?\s+(fox|abc|cbs|nbc)\b/i.exec(name);
  if (marketBeforeBrand && stationRegion(name, label)) return { id: marketBeforeBrand[1].toLowerCase(), alternate: true };
  return undefined;
}

export interface SportsGuideProgramme {
  title: string;
  subtitle?: string | null;
  description?: string;
  startUtc: string;
  endUtc: string;
}

export function sportsGuideWindow(event: SportsEvent): { startUtc: string; endUtc: string } {
  const kickoff = Date.parse(event.startUtc);
  return {
    startUtc: new Date(kickoff - 30 * minute).toISOString(),
    endUtc: new Date(kickoff + 4 * 60 * minute).toISOString(),
  };
}

const footballPrefix = /^(?:college football|ncaa football|ncaaf|nfl football|nfl)\b\s*/;
const ancillary = /\b(?:pregame|pre game|postgame|post game|recap|highlights|replay|encore|countdown)\b/;
function matchupSides(text: string): string[] {
  return text.replace(footballPrefix, "").replace(/ (?:live|football)$/, "").split(/ (?:vs|versus|at) /);
}

function guideEvidence<T extends SportsGuideProgramme>(event: SportsEvent, programmes: readonly T[]) {
  const kickoff = Date.parse(event.startUtc);
  const sport = event.league === "ncaaf" ? /^(?:college football|ncaa(?: college)? football|ncaaf)$/ : /^(?:nfl|nfl football)$/;
  const home = new Set([event.home, ...(event.homeAliases ?? [])].map(normalizeLiveTvSearchText));
  const away = new Set([event.away, ...(event.awayAliases ?? [])].map(normalizeLiveTvSearchText));
  const knownTeam = (name: string) => home.has(name) || away.has(name);
  const confirmed: T[] = [];
  const generic: T[] = [];
  let conflict = false;
  for (const programme of programmes) {
    const start = Date.parse(programme.startUtc);
    const end = Date.parse(programme.endUtc);
    if (!(end >= kickoff + 30 * minute && start <= kickoff + 20 * minute && end > start)) continue;
    const [title, subtitle, description] = [programme.title, programme.subtitle ?? "", programme.description ?? ""]
      .map(text => normalizeLiveTvSearchText(text.replace(/\s*@\s*/g, " at ")));
    const isGeneric = sport.test(title);
    const pairFields = isGeneric ? [title, subtitle, description] : [title, subtitle];
    const pairs = pairFields.map(matchupSides).filter(sides => sides.length === 2);
    const namedMatch = pairs.some(([a, b]) => a !== b && (
      (home.has(a) && !away.has(a) && away.has(b) && !home.has(b))
      || (away.has(a) && !home.has(a) && home.has(b) && !away.has(b))
    ));
    const gameWindow = start >= kickoff - 30 * minute;
    if (namedMatch && gameWindow && !ancillary.test(`${title} ${subtitle}`)) {
      confirmed.push(programme);
    } else if (ancillary.test(`${title} ${subtitle}`) || /\b(?:news|newscast)\b/.test(title)
      || (!namedMatch && pairs.some(sides => sides.every(side => knownTeam(side) || /^[a-z][a-z ]{1,40}$/.test(side))))) {
      conflict = true;
    } else if (isGeneric) {
      generic.push(programme);
    }
  }
  return { confirmed, generic, conflict };
}

export function sportsRecordingProgramme<T extends SportsGuideProgramme>(event: SportsEvent, channel: string, programmes: readonly T[]):
  { programme: T; guide: "matchup" | "generic" } | null {
  const { confirmed, generic, conflict } = guideEvidence(event, programmes);
  if (confirmed.length === 1) return { programme: confirmed[0], guide: "matchup" };
  if (confirmed.length || conflict || !matchSportsChannel(event, channel)) return null;
  const earliest = Date.parse(event.startUtc) - 30 * minute;
  const listings = generic.filter(programme => Date.parse(programme.startUtc) >= earliest);
  return listings.length === 1 ? { programme: listings[0], guide: "generic" } : null;
}

type Evidence = Pick<SportsChannelMatch, "confidence" | "reason">;

export function matchSportsChannel(
  event: SportsEvent,
  channel: string,
  programmes: readonly SportsGuideProgramme[] = [],
): Evidence | null {
  if (isIptvProviderHeading(channel)) return null;
  const identity = channelNetwork(channel);
  const assignments = identity ? event.broadcasts.filter(assignment => networkId(assignment.network) === identity.id) : [];
  if (!assignments.length && !programmes.length) return null;

  const { confirmed, generic, conflict } = guideEvidence(event, programmes);
  if (confirmed.length && !conflict) return { confidence: "epg-confirmed", reason: "guide-names-matchup" };

  if (!identity || !assignments.length) return null;
  if (conflict && !confirmed.length) return { confidence: "conflicting", reason: "different-programme" };
  if (confirmed.length && conflict) return { confidence: "possible", reason: "different-programme" };
  if (identity.alternate) return { confidence: "possible", reason: "alternate-feed" };
  const national = assignments.every(assignment => assignment.coverage === "national");
  if (!national) return { confidence: "possible", reason: "uncertain-market" };
  if (generic.length) return { confidence: "likely", reason: "guide-generic-football" };
  return { confidence: "likely", reason: "national-network" };
}

const confidenceOrder = { "epg-confirmed": 0, likely: 1, possible: 2, conflicting: 3 } as const;
export function compareSportsChannels(left: SportsChannelMatch, right: SportsChannelMatch): number {
  return confidenceOrder[left.confidence] - confidenceOrder[right.confidence]
    || Number(right.favourite) - Number(left.favourite)
    || left.channelName.localeCompare(right.channelName)
    || left.sourceName.localeCompare(right.sourceName);
}
