import { z } from "zod";
import type { PlaybackStartResult } from "./contracts";

export const SPORTS_SCHEDULE_MAX_BYTES = 512 * 1024;
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const eventId = z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9._:-]+$/);
const broadcastSchema = z.object({
  network: label,
  coverage: z.enum(["national", "regional", "unknown"]),
}).strict();

export const sportsLeagueSchema = z.enum(["ncaaf", "nfl"]);
export const sportsEventSchema = z.object({
    id: eventId,
    league: sportsLeagueSchema,
    away: label,
    home: label,
    awayAliases: z.array(label).max(8).optional(),
    homeAliases: z.array(label).max(8).optional(),
    startUtc: z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
    broadcasts: z.array(broadcastSchema).max(8),
}).strict();

export const sportsScheduleSchema = z.object({
  events: z.array(sportsEventSchema).min(1).max(500),
}).strict().refine(({ events }) => new Set(events.map(({ id }) => id)).size === events.length);

export type SportsEvent = z.infer<typeof sportsEventSchema>;
export type SportsLeague = z.infer<typeof sportsLeagueSchema>;
export const sportsDaySchema = z.iso.date();
export const sportsTimeZoneSchema = z.string().min(1).max(100).refine(value => {
  if (!/^[A-Za-z][A-Za-z0-9_+\/-]*$/.test(value)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
});
export const sportsRefreshIntervalSchema = z.union([z.literal(15), z.literal(30), z.literal(60)]);
export const sportsFeedKeySchema = z.string().trim().regex(/^bbs_live_[A-Za-z0-9_-]{8,200}$/);
export const sportsGuideUrlSchema = z.string().trim().pipe(z.enum([
  "https://epgtalk.com/Sports_guide.xml.gz",
  "https://raw.githubusercontent.com/acidjesuz/EPGTalk/master/Sports_guide.xml.gz",
]));
export const sportsFeedWebsiteSchema = z.object({ source: z.enum(["api", "guide"]) }).strict();
export const sportsScheduleRequestSchema = z.object({
  timeZone: sportsTimeZoneSchema,
  mode: z.enum(["cache", "auto", "refresh"]),
}).strict();
export const sportsScheduleSettingsSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("connect"), key: sportsFeedKeySchema, timeZone: sportsTimeZoneSchema }).strict(),
  z.object({ action: z.literal("connect-guide"), url: sportsGuideUrlSchema }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
  z.object({ action: z.literal("interval"), minutes: sportsRefreshIntervalSchema }).strict(),
]);
export type SportsScheduleRequest = z.infer<typeof sportsScheduleRequestSchema>;
export type SportsScheduleSettings = z.infer<typeof sportsScheduleSettingsSchema>;
export type SportsRefreshMinutes = z.infer<typeof sportsRefreshIntervalSchema>;

export interface SportsScheduleState {
  configured: boolean;
  source: "api" | "guide" | "none";
  refreshMinutes: SportsRefreshMinutes;
  days: string[];
  events: SportsEvent[];
  coverage: "empty" | "complete" | "partial";
  stale: boolean;
  message?: string;
}

export function sportsLocalDay(utcMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(utcMs);
  return ["year", "month", "day"].map(type => parts.find(part => part.type === type)?.value).join("-");
}

export function sportsUpcomingDays(utcMs: number, timeZone: string): string[] {
  const first = Date.parse(`${sportsLocalDay(utcMs, timeZone)}T00:00:00Z`);
  return [0, 1, 2].map(offset => new Date(first + offset * 86_400_000).toISOString().slice(0, 10));
}
export const sportsImportSchema = z.object({ text: z.string().max(SPORTS_SCHEDULE_MAX_BYTES) }).strict();
export const sportsFindSchema = z.object({ eventId }).strict();
export const sportsCandidateSchema = sportsFindSchema.extend({ candidateId: z.uuid() });
export type SportsCandidateInput = z.infer<typeof sportsCandidateSchema>;
export const sportsRecordingSchema = sportsCandidateSchema.extend({
  draftId: z.uuid(),
  times: z.object({ startUtc: z.iso.datetime(), endUtc: z.iso.datetime() }).strict().optional(),
});
export type SportsRecordingInput = z.infer<typeof sportsRecordingSchema>;

export interface SportsRecordingPlan {
  draftId: string;
  source: "jellyfin" | "iptv";
  startUtc: string;
  endUtc: string;
  programmeTitle: string | null;
  guide: "matchup" | "generic" | "estimate";
  alreadyScheduled: boolean;
}

export type SportsConfidence = "epg-confirmed" | "likely" | "possible" | "conflicting";
export type SportsMatchReason = "guide-names-matchup" | "guide-generic-football" | "national-network"
  | "uncertain-market" | "alternate-feed" | "different-programme" | "guide-matchup-unverified";

export interface SportsChannelMatch {
  candidateId: string;
  channelId: string;
  channelName: string;
  source: "jellyfin" | "iptv";
  sourceName: string;
  region?: string;
  favourite: boolean;
  confidence: SportsConfidence;
  reason: SportsMatchReason;
  guide: "unchecked" | "unavailable" | "stale" | "available";
}

export interface SportsChannelResults {
  channels: SportsChannelMatch[];
  limited: boolean;
}

export const SPORTS_IPC = {
  importSchedule: "sports:import-schedule",
  schedule: "sports:schedule",
  settings: "sports:schedule-settings",
  openFeedWebsite: "sports:open-feed-website",
  find: "sports:find-channels",
  verify: "sports:verify-channel",
  tune: "sports:tune-channel",
  planRecording: "sports:plan-recording",
  scheduleRecording: "sports:schedule-recording",
} as const;

export interface SportsBridge {
  importSchedule(input: { text: string }): Promise<SportsEvent[]>;
  getSchedule(input: SportsScheduleRequest): Promise<SportsScheduleState>;
  updateSettings(input: SportsScheduleSettings): Promise<void>;
  openFeedWebsite(input: z.infer<typeof sportsFeedWebsiteSchema>): Promise<void>;
  find(input: { eventId: string }): Promise<SportsChannelResults>;
  verify(input: SportsCandidateInput): Promise<SportsChannelMatch>;
  tune(input: SportsCandidateInput): Promise<PlaybackStartResult>;
  planRecording(input: SportsCandidateInput): Promise<SportsRecordingPlan>;
  scheduleRecording(input: SportsRecordingInput): Promise<"scheduled" | "already-scheduled">;
}
