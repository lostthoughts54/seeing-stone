import { randomUUID } from "node:crypto";
import type {
  ExternalSubtitleFormat,
  ExternalSubtitleTrack,
  HomePayload,
  LibrarySummary,
  LibraryFilterOptionsInput,
  FilterChoice,
  FilterChoicePage,
  BrowseQuery,
  BrowsePage,
  MediaItem,
  MediaVersion,
  PersonMediaResult,
  PlaybackMediaSegment,
  PlaybackMediaSegmentType,
  MediaSourceCapabilities,
  JellyfinConnectionDiagnostics,
  LiveTvGuide,
  LiveTvProgram,
  LiveTvCurrentRecording,
  LiveTvProgramSearch,
  LiveTvChannel,
  LiveTvRecording,
  LiveTvScheduleOptions,
  LiveTvSeriesTimer,
  LiveTvStatus,
  LiveTvTimer,
  PublicServerInfo,
  SafeSession,
  ServerConnection,
} from "../../shared/contracts";
import { groupPersonMediaResults } from "../../shared/personPresentation";
import { searchLiveTvGuide } from "../../shared/liveTvSearch";
import { groupMovieVersions, versionsFromCapabilities } from "../../shared/mediaVersions";
import type { PlaybackActionKind } from "./persistenceTypes";
import type { DeviceIdentity } from "./deviceIdentity";
import { AppError } from "./errors";
import type { SecureSessionStore, StoredSession } from "./secureSession";
import { logger } from "./logger";

const ITEM_FIELDS = [
  "Overview",
  "Genres",
  "PrimaryImageAspectRatio",
  "MediaSources",
  "MediaStreams",
  "RemoteTrailers",
  "ParentId",
  "SeriesId",
  "SeriesName",
  "SeasonId",
  "SeasonName",
  "IndexNumber",
  "ParentIndexNumber",
  "RunTimeTicks",
  "DateCreated",
  "ProductionYear",
  "PremiereDate",
  "OfficialRating",
  "CommunityRating",
  "People",
  "ProviderIds",
].join(",");

// Library grids intentionally avoid details-only payloads such as People,
// MediaStreams, MediaSources, ProviderIds, and full overviews.
const BROWSE_ITEM_FIELDS = [
  "Genres",
  "PrimaryImageAspectRatio",
  "DateCreated",
].join(",");

// Home only renders cards. Playback sources, streams, people, trailers, and
// provider IDs are fetched later by the details/playback paths.
const HOME_ITEM_FIELDS = [
  "Overview",
  "Genres",
  "PrimaryImageAspectRatio",
  "ParentId",
  "SeriesId",
  "SeriesName",
  "SeasonId",
  "SeasonName",
  "IndexNumber",
  "ParentIndexNumber",
  "RunTimeTicks",
  "DateCreated",
  "ProductionYear",
  "PremiereDate",
  "OfficialRating",
  "CommunityRating",
].join(",");
const HOME_ROW_TIMEOUT_MS = 6_000;
const PEOPLE_FILTER_CACHE_TTL_MS = 5 * 60_000;
const PEOPLE_FILTER_CACHE_SCOPES = 4;
const PEOPLE_FILTER_PAGE_SIZE = 250;
const PEOPLE_FILTER_MAX_ITEMS = 50_000;
const PEOPLE_FILTER_MAX_PEOPLE = 100_000;
const PEOPLE_FILTER_TIMEOUT_MS = 90_000;

interface PeopleFilterCacheEntry {
  expiresAt: number;
  promise: Promise<FilterChoice[]>;
}

type JsonRecord = Record<string, unknown>;
type AuthenticatedRequestOptions = {
  markUnavailableOnFailure?: boolean;
};
const MAX_PLAYBACK_TICKS = 864_000_000_000;
const MEDIA_SEGMENT_TYPES = new Set<PlaybackMediaSegmentType>(["Intro", "Recap", "Outro"]);

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" ? value as JsonRecord : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function sanitizeMediaSegments(value: unknown): PlaybackMediaSegment[] {
  const records = asRecord(value);
  const items = Array.isArray(value) ? value : Array.isArray(records.Items) ? records.Items : [];
  if (items.length > 256) return [];
  const unique = new Map<string, PlaybackMediaSegment>();
  for (const candidate of items) {
    const segment = asRecord(candidate);
    const type = typeof segment.Type === "string" && MEDIA_SEGMENT_TYPES.has(segment.Type as PlaybackMediaSegmentType)
      ? segment.Type as PlaybackMediaSegmentType
      : null;
    const startTicks = segment.StartTicks;
    const endTicks = segment.EndTicks;
    if (!type || !Number.isSafeInteger(startTicks) || !Number.isSafeInteger(endTicks)) continue;
    const start = startTicks as number;
    const end = endTicks as number;
    if (start < 0 || end <= start || end > MAX_PLAYBACK_TICKS) continue;
    const normalized = { type, startTicks: start, endTicks: end };
    unique.set(`${type}:${startTicks}:${endTicks}`, normalized);
  }
  const result = [...unique.values()].sort((left, right) => (
    left.startTicks - right.startTicks || left.endTicks - right.endTicks || left.type.localeCompare(right.type)
  ));
  return result.length <= 64 ? result : [];
}

function nullableString(value: unknown): string | null {
  const result = asString(value);
  return result || null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boundedNullableString(value: unknown, maximum: number): string | null {
  return nullableString(value)?.slice(0, maximum) ?? null;
}

const SENSITIVE_DIAGNOSTIC = /(?:https?:\/\/|file:\/\/|[a-z]:[\\/]|\\\\|\/[^\s,]+\/|api[_-]?key|access[_-]?token|authorization|bearer\s)/i;

function safeOpaqueIdentifier(value: unknown, maximum = 256): string | null {
  const result = asString(value).trim();
  return result.length > 0 && result.length <= maximum && /^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(result)
    ? result
    : null;
}

function safeDiagnostic(value: unknown, maximum: number, allowed: RegExp): string | null {
  const result = asString(value).trim().slice(0, maximum);
  if (!result || SENSITIVE_DIAGNOSTIC.test(result) || !allowed.test(result)) return null;
  return result;
}

const safeDiagnosticToken = (value: unknown, maximum = 64): string | null =>
  safeDiagnostic(value, maximum, /^[A-Za-z0-9][A-Za-z0-9 .,_+()~-]*$/);
const safeDiagnosticPhrase = (value: unknown, maximum = 256): string | null =>
  safeDiagnostic(value, maximum, /^[A-Za-z0-9][A-Za-z0-9 .,_+():~-]*$/);

function safeVersionName(value: unknown): string | null {
  const result = asString(value).replace(/\0/g, "").trim().slice(0, 80);
  if (!result || SENSITIVE_DIAGNOSTIC.test(result) || /[\\/]/.test(result)
    || /\.(?:mkv|mp4|m4v|mov|avi|ts|m2ts|webm)$/i.test(result)
    || !/[\p{L}\p{N}]/u.test(result)) return null;
  return result;
}

function safeProviderIds(value: unknown): Record<string, string> {
  const providers = asRecord(value);
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(providers)) {
    const key = rawKey.trim().slice(0, 32);
    const id = asString(rawValue).trim().slice(0, 128);
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(key)
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) continue;
    result[key] = id;
  }
  return result;
}

function transcodeReasonsFromUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 16_384) return null;
  try {
    const parsed = new URL(value, "http://seeing-stone.invalid");
    const raw = parsed.searchParams.get("TranscodeReasons")
      ?? parsed.searchParams.get("transcodeReasons");
    if (!raw) return null;
    return raw.split(/[,|;]/)
      .map((reason) => safeDiagnosticPhrase(reason.trim(), 128))
      .filter((reason): reason is string => Boolean(reason))
      .slice(0, 16)
      .join(", ") || null;
  } catch {
    return null;
  }
}

export function seeingStoneMpvDeviceProfile(): JsonRecord {
  return {
    Name: "Seeing Stone mpv",
    // This is the player's decoding/network capability, not a requested
    // transcode quality. Jellyfin still applies its server and per-user caps.
    MaxStreamingBitrate: 200_000_000,
    MaxStaticBitrate: 200_000_000,
    DirectPlayProfiles: [
      { Container: "mp4,m4v,mov", Type: "Video", VideoCodec: "h264,hevc,av1,mpeg4", AudioCodec: "aac,ac3,eac3,mp3,flac,alac,opus" },
      { Container: "mkv,webm", Type: "Video", VideoCodec: "h264,hevc,av1,vp9,vp8,mpeg4,mpeg2video,vc1,theora", AudioCodec: "aac,ac3,eac3,mp3,flac,alac,opus,vorbis,dts,truehd" },
      { Container: "ts,mpegts,m2ts", Type: "Video", VideoCodec: "h264,hevc,mpeg2video,vc1", AudioCodec: "aac,ac3,eac3,mp2,mp3,dts" },
      { Container: "avi,flv,ogv", Type: "Video", VideoCodec: "h264,mpeg4,mpeg2video,vc1,theora", AudioCodec: "aac,ac3,mp3,vorbis" },
    ],
    TranscodingProfiles: [{
      Container: "mp4",
      Type: "Video",
      VideoCodec: "h264,hevc,av1",
      AudioCodec: "aac,ac3,eac3,mp3,flac,alac,opus",
      Protocol: "http",
      Context: "Streaming",
      CopyTimestamps: false,
      EnableSubtitlesInManifest: false,
      MaxAudioChannels: "8",
    }],
    CodecProfiles: [],
    ContainerProfiles: [],
    SubtitleProfiles: [
      { Format: "srt", Method: "External" },
      { Format: "subrip", Method: "External" },
      { Format: "ass", Method: "External" },
      { Format: "ssa", Method: "External" },
      { Format: "vtt", Method: "External" },
      { Format: "pgssub,dvdsub", Method: "Embed" },
    ],
  };
}

function mediaSourceCapabilities(itemId: string, value: unknown): MediaSourceCapabilities {
  const result = asRecord(value);
  const sources = Array.isArray(result.MediaSources) ? result.MediaSources : [];
  return {
    itemId,
    sources: sources.map((entry) => {
      const source = asRecord(entry);
      const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams.map(asRecord) : [];
      const video = streams.find((stream) => stream.Type === "Video");
      const audio = streams.find((stream) => stream.Type === "Audio");
      const width = nullableNumber(video?.Width);
      const height = nullableNumber(video?.Height);
      const declaredTranscodeReasons = Array.isArray(source.TranscodingReasons)
        ? source.TranscodingReasons.map((reason) => safeDiagnosticPhrase(reason, 128)).filter((reason): reason is string => Boolean(reason)).slice(0, 16).join(", ") || null
        : safeDiagnosticPhrase(source.TranscodingReasons, 512);
      const transcodeReasons = declaredTranscodeReasons ?? transcodeReasonsFromUrl(source.TranscodingUrl);
      return {
        id: safeOpaqueIdentifier(source.Id) ?? "",
        name: safeVersionName(source.Name),
        container: safeDiagnosticToken(source.Container),
        size: nullableNumber(source.Size),
        supportsDirectPlay: source.SupportsDirectPlay === true,
        supportsDirectStream: source.SupportsDirectStream === true,
        supportsTranscoding: source.SupportsTranscoding === true,
        videoCodec: safeDiagnosticToken(video?.Codec),
        audioCodec: safeDiagnosticToken(audio?.Codec),
        audioChannels: safeDiagnosticToken(audio?.ChannelLayout) ?? (nullableNumber(audio?.Channels)?.toString() ?? null),
        width,
        height,
        bitrate: nullableNumber(source.Bitrate) ?? nullableNumber(video?.BitRate),
        videoRange: safeDiagnosticToken(video?.VideoRange),
        transcodeReason: transcodeReasons,
        externalSubtitles: externalSubtitles(source.MediaStreams),
      };
    }).filter((source) => source.id),
  };
}

export interface PlaybackSourceInfo {
  capabilities: MediaSourceCapabilities;
  playSessionId: string | null;
  /** Main-process-only. Never include this value in a renderer contract. */
  liveStreamId: string | null;
  /** Main-process-only negotiated routes. They may contain authenticated query data. */
  negotiatedSources: Array<{
    sourceId: string;
    directStreamUrl: string | null;
    transcodingUrl: string | null;
  }>;
}

function mainOnlyStreamUrl(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 16_384 ? value : null;
}

function externalSubtitleFormat(value: unknown): ExternalSubtitleFormat {
  const codec = asString(value).trim().toLocaleLowerCase("en-US");
  if (codec === "ass") return "ass";
  if (codec === "ssa") return "ssa";
  if (codec === "vtt" || codec === "webvtt") return "vtt";
  return "srt";
}

function externalSubtitles(value: unknown): ExternalSubtitleTrack[] {
  const result: ExternalSubtitleTrack[] = [];
  const seen = new Set<number>();
  for (const entry of Array.isArray(value) ? value : []) {
    const stream = asRecord(entry);
    const streamType = typeof stream.Type === "string" ? stream.Type.toLocaleLowerCase("en-US") : stream.Type;
    const streamIndex = stream.Index;
    if ((streamType !== 2 && streamType !== "subtitle")
      || stream.IsExternal !== true
      || stream.IsTextSubtitleStream === false
      || stream.SupportsExternalStream === false
      || !Number.isSafeInteger(streamIndex)
      || (streamIndex as number) < 0
      || seen.has(streamIndex as number)) continue;
    seen.add(streamIndex as number);
    result.push({
      streamIndex: streamIndex as number,
      format: externalSubtitleFormat(stream.Codec),
      title: safeDiagnosticPhrase(nullableString(stream.DisplayTitle) ?? nullableString(stream.Title), 256),
      language: safeDiagnosticToken(stream.Language, 32),
      isDefault: stream.IsDefault === true,
      isForced: stream.IsForced === true,
    });
    if (result.length === 32) break;
  }
  return result;
}

function premiereYear(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1000 && year <= 9999 ? year : null;
}

export function normalizeServerUrl(value: string): string {
  const parsed = new URL(value.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new AppError("INVALID_SERVER", "Use an HTTP or HTTPS Jellyfin address.", 400);
  if (parsed.username || parsed.password) throw new AppError("INVALID_SERVER", "Server addresses cannot contain credentials.", 400);
  if (parsed.search || parsed.hash) throw new AppError("INVALID_SERVER", "Server addresses cannot contain a query or fragment.", 400);
  return parsed.toString().replace(/\/$/, "");
}

export function sanitizeMediaItem(value: unknown): MediaItem {
  const item = asRecord(value);
  const imageTags = asRecord(item.ImageTags);
  const userData = asRecord(item.UserData);
  const remoteTrailers = Array.isArray(item.RemoteTrailers) ? item.RemoteTrailers : [];
  const type = asString(item.Type, "Video") as MediaItem["type"];
  const people = Array.isArray(item.People) ? item.People : [];
  const id = asString(item.Id);
  const capabilities = mediaSourceCapabilities(id, item);
  return {
    id,
    name: asString(item.Name, "Untitled"),
    type: ["Movie", "Series", "Season", "Episode", "BoxSet", "Video", "TvChannel", "Program"].includes(type) ? type : "Video",
    overview: asString(item.Overview),
    productionYear: nullableNumber(item.ProductionYear),
    premiereYear: premiereYear(item.PremiereDate),
    dateCreated: nullableString(item.DateCreated),
    officialRating: nullableString(item.OfficialRating)?.slice(0, 32) ?? null,
    communityRating: nullableNumber(item.CommunityRating),
    runTimeTicks: asNumber(item.RunTimeTicks),
    genres: Array.isArray(item.Genres) ? item.Genres.filter((entry): entry is string => typeof entry === "string").slice(0, 32) : [],
    people: people.map(asRecord).map((person) => ({
      id: safeOpaqueIdentifier(person.Id) ?? "",
      name: boundedNullableString(person.Name, 1024) ?? "",
      role: boundedNullableString(person.Role, 256) ?? "",
      type: boundedNullableString(person.Type, 64) ?? "",
      primaryImageTag: safeOpaqueIdentifier(person.PrimaryImageTag),
    })).filter((person) => person.id && person.name).slice(0, 32),
    primaryImageAspectRatio: nullableNumber(item.PrimaryImageAspectRatio),
    imageTags: {
      Primary: nullableString(imageTags.Primary) ?? undefined,
      Backdrop: nullableString(imageTags.Backdrop) ?? undefined,
      Thumb: nullableString(imageTags.Thumb) ?? undefined,
    },
    backdropImageTag: Array.isArray(item.BackdropImageTags) ? nullableString(item.BackdropImageTags[0]) : null,
    parentThumbItemId: nullableString(item.ParentThumbItemId),
    parentThumbImageTag: nullableString(item.ParentThumbImageTag),
    seriesId: nullableString(item.SeriesId),
    seriesName: nullableString(item.SeriesName),
    seasonId: nullableString(item.SeasonId),
    indexNumber: nullableNumber(item.IndexNumber),
    parentIndexNumber: nullableNumber(item.ParentIndexNumber),
    userData: {
      played: userData.Played === true,
      favorite: userData.IsFavorite === true,
      playbackPositionTicks: asNumber(userData.PlaybackPositionTicks),
      playedPercentage: asNumber(userData.PlayedPercentage),
    },
    hasTrailer: remoteTrailers.some((entry) => {
      const url = asString(asRecord(entry).Url);
      try { return ["http:", "https:"].includes(new URL(url).protocol); } catch { return false; }
    }),
    playable: type === "Movie" || type === "Episode" || type === "Video" || type === "TvChannel",
    providerIds: safeProviderIds(item.ProviderIds),
    presentationUniqueKey: safeOpaqueIdentifier(item.PresentationUniqueKey),
    mediaVersions: type === "Movie" ? versionsFromCapabilities(capabilities).map((version) => ({
      ...version,
      runtimeTicks: nullableNumber(item.RunTimeTicks),
    })) : undefined,
  };
}

function isoDate(value: unknown): string {
  const parsed = Date.parse(asString(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString();
}

function firstValidIsoDate(...values: unknown[]): string | null {
  for (const value of values) {
    const parsed = Date.parse(asString(value));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function safeLiveTvText(value: unknown, fallback: string, maximum: number): string {
  const text = asString(value).replace(/\0/g, "").trim().slice(0, maximum);
  return text && !SENSITIVE_DIAGNOSTIC.test(text) ? text : fallback;
}

function safeLiveTvStrings(...values: unknown[]): string[] {
  const strings: string[] = [];
  const append = (value: unknown): void => {
    if (typeof value === "string") {
      const sanitized = safeLiveTvText(value, "", 256);
      if (sanitized) strings.push(sanitized);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, 64)) append(entry);
      return;
    }
    const record = asRecord(value);
    if (record.Name !== undefined) append(record.Name);
  };
  for (const value of values) append(value);
  return [...new Set(strings)].slice(0, 64);
}

function sanitizeLiveTvProgram(value: unknown): LiveTvProgram {
  const item = asRecord(value);
  return {
    id: safeOpaqueIdentifier(item.Id) ?? "",
    channelId: safeOpaqueIdentifier(item.ChannelId) ?? "",
    name: safeLiveTvText(item.Name, "Untitled", 1024),
    overview: safeLiveTvText(item.Overview, "", 32_768),
    genres: safeLiveTvStrings(item.Genres, item.Tags),
    startUtc: isoDate(item.StartDate),
    endUtc: isoDate(item.EndDate),
    episodeTitle: boundedNullableString(item.EpisodeTitle, 1024),
    seasonNumber: nullableNumber(item.ParentIndexNumber),
    episodeNumber: nullableNumber(item.IndexNumber),
    isLive: item.IsLive === true,
    isSeries: item.IsSeries === true || Boolean(item.SeriesId),
    isMovie: item.IsMovie === true,
    isNews: item.IsNews === true,
    isKids: item.IsKids === true,
    isSports: item.IsSports === true,
    timerId: safeOpaqueIdentifier(item.TimerId),
    seriesTimerId: safeOpaqueIdentifier(item.SeriesTimerId),
  };
}

function sanitizeLiveTvChannel(value: unknown): LiveTvChannel {
  const channel = asRecord(value);
  const imageTags = asRecord(channel.ImageTags);
  const userData = asRecord(channel.UserData);
  const current = asRecord(channel.CurrentProgram);
  return {
    id: safeOpaqueIdentifier(channel.Id) ?? "",
    name: safeLiveTvText(channel.Name, "Channel", 1024),
    number: boundedNullableString(channel.Number, 32),
    categories: safeLiveTvStrings(channel.ChannelType, channel.Genres, channel.Tags, channel.Studios, channel.Groups, channel.Category, channel.GroupName),
    imageTag: boundedNullableString(imageTags.Primary, 256),
    isFavorite: userData.IsFavorite === true,
    currentProgramId: safeOpaqueIdentifier(current.Id),
  };
}

const LIVE_TV_SEARCH_TTL_MS = 5 * 60_000;
const LIVE_TV_SEARCH_HORIZON_MS = 7 * 24 * 60 * 60_000;
const LIVE_TV_SEARCH_PAGE_SIZE = 1000;
const LIVE_TV_SEARCH_MAX_PAGES = 10;
const LIVE_TV_CHANNEL_PAGE_SIZE = 250;
const EXPECTED_UPSTREAM_CHANNEL_COUNT = 691;

interface LiveTvSearchCache {
  expiresAt: number;
  channels: LiveTvChannel[];
  programs: LiveTvProgram[];
  horizonStartUtc: string;
  horizonEndUtc: string;
  truncated: boolean;
}

function sanitizeLiveTvTimer(value: unknown): LiveTvTimer {
  const timer = asRecord(value);
  return {
    id: safeOpaqueIdentifier(timer.Id) ?? "",
    programId: safeOpaqueIdentifier(timer.ProgramId),
    channelId: safeOpaqueIdentifier(timer.ChannelId),
    name: safeLiveTvText(timer.Name, "Scheduled recording", 1024),
    startUtc: isoDate(timer.StartDate),
    endUtc: isoDate(timer.EndDate),
    status: safeDiagnosticPhrase(timer.Status, 64) ?? "New",
    seriesTimerId: safeOpaqueIdentifier(timer.SeriesTimerId),
  };
}

function sanitizeLiveTvSeriesTimer(value: unknown): LiveTvSeriesTimer {
  const timer = asRecord(value);
  return {
    id: safeOpaqueIdentifier(timer.Id) ?? "",
    programId: safeOpaqueIdentifier(timer.ProgramId),
    name: safeLiveTvText(timer.Name, "Series recording", 1024),
    recordNewOnly: timer.RecordNewOnly === true,
    recordAnyChannel: timer.RecordAnyChannel === true,
    recordAnyTime: timer.RecordAnyTime === true,
    daysOfWeek: (Array.isArray(timer.Days) ? timer.Days : []).filter((day): day is string => typeof day === "string").slice(0, 7),
    prePaddingSeconds: Math.max(0, asNumber(timer.PrePaddingSeconds)),
    postPaddingSeconds: Math.max(0, asNumber(timer.PostPaddingSeconds)),
    keepUpTo: nullableNumber(timer.KeepUpTo),
  };
}

function sanitizeLibrary(value: unknown): LibrarySummary {
  const library = asRecord(value);
  return {
    id: asString(library.Id),
    name: asString(library.Name, "Library"),
    collectionType: nullableString(library.CollectionType),
  };
}

interface AuthenticatedState extends StoredSession {}
export interface AuthenticatedContext {
  serverId: string;
  serverAddress: string;
  serverName: string;
  userId: string;
  userName: string;
}
export interface AuthenticatedSocketContext extends AuthenticatedContext {
  serverVersion: string;
  authorizationHeader: string;
  deviceId: string;
  sessionRevision: number;
  signal: AbortSignal;
}
export interface ServerTimeResponse {
  requestReceptionTime: string;
  responseTransmissionTime: string;
}
export interface SeriesEpisodesPage {
  items: MediaItem[];
  startIndex: number;
  totalRecordCount: number;
  sessionRevision: number;
}
export type SyncPlayEndpoint =
  | "/SyncPlay/List"
  | "/SyncPlay/New"
  | "/SyncPlay/Join"
  | "/SyncPlay/Leave"
  | "/SyncPlay/SetNewQueue"
  | "/SyncPlay/Pause"
  | "/SyncPlay/Unpause"
  | "/SyncPlay/Seek"
  | "/SyncPlay/Stop"
  | "/SyncPlay/Ready"
  | "/SyncPlay/Buffering"
  | "/SyncPlay/Ping";
const syncPlayEndpoints = new Set<SyncPlayEndpoint>([
  "/SyncPlay/List", "/SyncPlay/New", "/SyncPlay/Join", "/SyncPlay/Leave", "/SyncPlay/SetNewQueue",
  "/SyncPlay/Pause", "/SyncPlay/Unpause", "/SyncPlay/Seek", "/SyncPlay/Stop", "/SyncPlay/Ready",
  "/SyncPlay/Buffering", "/SyncPlay/Ping",
]);
interface PendingConnection {
  server: PublicServerInfo;
  expiresAt: number;
}

const CONNECTION_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CONNECTIONS = 16;

export interface JellyfinConnectionClock {
  monotonicNow(): number;
  wallNow(): number;
}

const systemConnectionClock: JellyfinConnectionClock = {
  monotonicNow: () => performance.now(),
  wallNow: () => Date.now(),
};

interface ConnectionMeasurement {
  requestSequence: number;
  sessionRevision: number;
  state: "connected" | "offline" | "reconnecting";
  requestLatencyMs: number | null;
  measuredAt: string;
}

export class JellyfinApi {
  private session: AuthenticatedState | null = null;
  private sessionController = new AbortController();
  private sessionMutationTail: Promise<void> = Promise.resolve();
  private sessionRevision = 0;
  private readonly pendingConnections = new Map<string, PendingConnection>();
  private requestMeasurementSequence = 0;
  private connectionMeasurement: ConnectionMeasurement | null = null;
  private liveTvSearchCache: LiveTvSearchCache | null = null;
  private liveTvSearchCachePromise: Promise<LiveTvSearchCache> | null = null;
  private browseController: AbortController | null = null;
  private readonly peopleFilterCache = new Map<string, PeopleFilterCacheEntry>();
  private readonly connectionListeners = new Set<(diagnostics: JellyfinConnectionDiagnostics) => void>();

  constructor(
    private readonly identity: DeviceIdentity,
    private readonly sessionStore: SecureSessionStore,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly connectionClock: JellyfinConnectionClock = systemConnectionClock,
  ) {}

  async getPublicServerInfo(serverUrl: string): Promise<PublicServerInfo> {
    const address = normalizeServerUrl(serverUrl);
    let response: Response;
    try {
      response = await fetch(`${address}/System/Info/Public`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
    } catch {
      throw new AppError("SERVER_UNREACHABLE", "Could not reach that Jellyfin server.");
    }
    if (!response.ok) throw new AppError("SERVER_UNREACHABLE", "That address did not respond as a Jellyfin server.", response.status);
    const value = asRecord(await response.json());
    const id = asString(value.Id);
    if (!id) throw new AppError("INVALID_SERVER", "That address did not return a Jellyfin server identity.");
    return { address, id, name: asString(value.ServerName, "Jellyfin"), version: asString(value.Version) };
  }

  async connect(serverUrl: string): Promise<ServerConnection> {
    const server = await this.getPublicServerInfo(serverUrl);
    const now = Date.now();
    for (const [id, pending] of this.pendingConnections) {
      if (pending.expiresAt <= now) this.pendingConnections.delete(id);
    }
    while (this.pendingConnections.size >= MAX_PENDING_CONNECTIONS) {
      const oldest = this.pendingConnections.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pendingConnections.delete(oldest);
    }
    const connectionId = randomUUID();
    this.pendingConnections.set(connectionId, { server, expiresAt: now + CONNECTION_TTL_MS });
    return { ...server, connectionId };
  }

  async login(connectionId: string, username: string, password: string, remember: boolean): Promise<SafeSession> {
    return this.runSessionMutation(async () => {
      const pending = this.pendingConnections.get(connectionId);
      if (!pending || pending.expiresAt <= Date.now()) {
        this.pendingConnections.delete(connectionId);
        throw new AppError("INVALID_CONNECTION", "Connect to the Jellyfin server again before signing in.", 400);
      }
      const server = pending.server;
      let response: Response;
      try {
        response = await fetch(`${server.address}/Users/AuthenticateByName`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Emby-Authorization": this.authorizationHeader() },
          body: JSON.stringify({ Username: username, Pw: password }),
          signal: AbortSignal.timeout(10000),
          redirect: "manual",
        });
      } catch {
        throw new AppError("SERVER_UNREACHABLE", "The Jellyfin server could not be reached.");
      }
      if (!response.ok) throw new AppError("AUTH_FAILED", response.status === 401 ? "The username or password was not accepted." : "Jellyfin sign-in failed.", response.status);
      const result = asRecord(await response.json());
      const user = asRecord(result.User);
      const accessToken = asString(result.AccessToken);
      const userId = asString(user.Id);
      if (!accessToken || !userId) throw new AppError("AUTH_FAILED", "Jellyfin returned an incomplete sign-in response.");
      const authenticatedSession: AuthenticatedState = {
        serverUrl: server.address,
        serverId: server.id,
        serverName: server.name,
        serverVersion: server.version,
        userId,
        userName: asString(user.Name, username),
        accessToken,
      };
      await this.sessionStore.save(authenticatedSession, remember);
      this.setSession(authenticatedSession);
      this.pendingConnections.delete(connectionId);
      return this.safeSession();
    });
  }

  async restore(): Promise<SafeSession> {
    return this.runSessionMutation(async () => {
      const stored = await this.sessionStore.restore();
      if (!stored) {
        this.setSession(null);
        return this.safeSession();
      }
      this.setSession(stored);
      try {
        await this.request(`/Users/${encodeURIComponent(stored.userId)}`);
        return this.safeSession();
      } catch (error) {
        if (error instanceof AppError && error.code === "SESSION_EXPIRED") {
          this.setSession(null);
          await this.sessionStore.clear();
          return this.safeSession();
        }
        // A protected session remains authoritative while the server is offline.
        // Only an explicit 401 proves that the token is no longer valid.
        return this.safeSession();
      }
    });
  }

  getSafeSession(): SafeSession {
    return this.safeSession();
  }

  getConnectionDiagnostics(): JellyfinConnectionDiagnostics {
    if (!this.session) {
      return {
        state: "unknown",
        serverName: null,
        serverVersion: null,
        requestLatencyMs: null,
        measuredAt: null,
      };
    }
    const measurement = this.connectionMeasurement?.sessionRevision === this.sessionRevision
      ? this.connectionMeasurement
      : null;
    return {
      state: measurement?.state ?? "unknown",
      serverName: this.session.serverName.slice(0, 256) || "Jellyfin",
      serverVersion: this.session.serverVersion.slice(0, 64) || null,
      requestLatencyMs: measurement?.requestLatencyMs ?? null,
      measuredAt: measurement?.measuredAt ?? null,
    };
  }

  onConnectionDiagnostics(listener: (diagnostics: JellyfinConnectionDiagnostics) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  getAuthenticatedContext(): AuthenticatedContext {
    const session = this.requireSession();
    return {
      serverId: session.serverId,
      serverAddress: session.serverUrl,
      serverName: session.serverName,
      userId: session.userId,
      userName: session.userName,
    };
  }

  /** Main-process-only transport material for authenticated Jellyfin protocols. */
  getAuthenticatedSocketContext(): AuthenticatedSocketContext {
    const session = this.requireSession();
    return {
      ...this.getAuthenticatedContext(),
      serverVersion: session.serverVersion,
      authorizationHeader: this.authorizationHeader(session.accessToken),
      deviceId: this.identity.deviceId,
      sessionRevision: this.sessionRevision,
      signal: this.sessionController.signal,
    };
  }

  /** Authenticated main-process extension endpoint; never expose this method through preload. */
  syncPlayRequest(path: SyncPlayEndpoint, body?: unknown, method: "GET" | "POST" = body === undefined ? "GET" : "POST"): Promise<unknown> {
    if (!syncPlayEndpoints.has(path)) {
      throw new AppError("INVALID_SYNCPLAY_ENDPOINT", "The SyncPlay endpoint is invalid.", 400);
    }
    return this.request(path, {}, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Authenticated main-process boundary for the bundled YouTube Rooms Jellyfin plugin. */
  youtubeRoomRequest(path: string, body?: unknown, method: "GET" | "POST" | "DELETE" = body === undefined ? "GET" : "POST"): Promise<unknown> {
    if (!/^\/SeeingStone\/YouTubeRooms(?:\/open|\/[A-Za-z0-9_-]{43}\/(?:join|leave|video|action|presence|queue\/add|queue\/action|advance|handoff))?$/.test(path)) {
      throw new AppError("INVALID_YOUTUBE_ROOM_ENDPOINT", "The YouTube room endpoint is invalid.", 400);
    }
    return this.request(path, {}, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  playerFeaturesRequest(body?: unknown): Promise<unknown> {
    return this.request(body === undefined ? "/SeeingStone/PlayerFeatures" : "/SeeingStone/PlayerFeatures/command", {}, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Authenticated NTP-style time sample used only by the main-process SyncPlay coordinator. */
  async getServerTime(): Promise<ServerTimeResponse> {
    const value = asRecord(await this.request("/GetUtcTime"));
    const requestReceptionTime = String(value.RequestReceptionTime || "");
    const responseTransmissionTime = String(value.ResponseTransmissionTime || "");
    if (!Number.isFinite(Date.parse(requestReceptionTime)) || !Number.isFinite(Date.parse(responseTransmissionTime))) {
      throw new AppError("SYNCPLAY_TIME_INVALID", "The Jellyfin server returned an invalid time sample.", 502);
    }
    return { requestReceptionTime, responseTransmissionTime };
  }

  async logout(): Promise<SafeSession> {
    return this.runSessionMutation(async () => {
      await this.sessionStore.clear();
      this.setSession(null);
      this.pendingConnections.clear();
      return this.safeSession();
    });
  }

  async getLibraries(): Promise<LibrarySummary[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Views`));
    const libraries = this.items(result).map(sanitizeLibrary).filter((library) => library.id);
    return [...new Map(libraries.map((library) => [library.id, library])).values()];
  }

  async getHome(): Promise<HomePayload> {
    const libraries = await this.getLibraries();
    const session = this.requireSession();
    const homeRequest = (path: string, params: Record<string, string>): Promise<unknown> => this.request(
      path,
      params,
      { signal: AbortSignal.timeout(HOME_ROW_TIMEOUT_MS) },
      { markUnavailableOnFailure: false },
    );
    const rowLibraries = libraries.filter((library) => library.collectionType === "movies" || library.collectionType === "tvshows");
    const results = await Promise.allSettled([
      homeRequest(`/Users/${encodeURIComponent(session.userId)}/Items/Resume`, {
        Limit: "20", MediaTypes: "Video", Fields: HOME_ITEM_FIELDS,
      }),
      homeRequest("/Shows/NextUp", { UserId: session.userId, Limit: "20", Fields: HOME_ITEM_FIELDS }),
      ...rowLibraries
        .map((library) => homeRequest("/Items/Latest", {
          UserId: session.userId,
          ParentId: library.id,
          GroupItems: "true",
          Fields: HOME_ITEM_FIELDS,
          Limit: "20",
        })),
    ]);
    const valueOrEmpty = (result: PromiseSettledResult<unknown>): unknown => result.status === "fulfilled" ? result.value : {};
    const resumeResult = valueOrEmpty(results[0]);
    const nextUpResult = valueOrEmpty(results[1]);
    const latestResults = results.slice(2).map(valueOrEmpty);
    const latestRows = rowLibraries.map((library, index) => ({
      library,
      items: groupMovieVersions((Array.isArray(latestResults[index]) ? latestResults[index] : []).map(sanitizeMediaItem)).slice(0, 20),
    }));
    return {
      libraries,
      resumeItems: groupMovieVersions(this.items(asRecord(resumeResult)).map(sanitizeMediaItem)),
      nextUpItems: this.items(asRecord(nextUpResult)).map(sanitizeMediaItem),
      latestRows,
    };
  }

  async getNextUpForSeries(seriesId: string): Promise<MediaItem | null> {
    const session = this.requireSession();
    const result = asRecord(await this.request("/Shows/NextUp", {
      UserId: session.userId,
      SeriesId: seriesId,
      Limit: "1",
      Fields: ITEM_FIELDS,
      EnableResumable: "true",
    }));
    const item = this.items(result).map(sanitizeMediaItem)
      .find((entry) => entry.type === "Episode" && entry.playable && entry.seriesId === seriesId);
    return item ?? null;
  }

  async getLibraryItems(libraryId: string, type: "Movie" | "Series" | "Mixed", limit: number): Promise<MediaItem[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
      ParentId: libraryId,
      Recursive: "true",
      IncludeItemTypes: type === "Mixed" ? "Movie,Series,Video,MusicVideo" : type,
      SortBy: "SortName",
      SortOrder: "Ascending",
      Fields: ITEM_FIELDS,
      Limit: String(limit),
    }));
    return groupMovieVersions(this.items(result).map(sanitizeMediaItem));
  }

  async getLibraryItemsPage(
    libraryId: string,
    type: "Movie" | "Series",
    startIndex: number,
    limit: number,
    sort: "recently-added" | "release-date" | "alphabetical",
  ): Promise<{ items: MediaItem[]; totalRecordCount: number }> {
    const session = this.requireSession();
    const sorting = sort === "recently-added"
      ? { SortBy: "DateCreated,SortName", SortOrder: "Descending" }
      : sort === "release-date"
        ? { SortBy: "PremiereDate,SortName", SortOrder: "Descending" }
        : { SortBy: "SortName", SortOrder: "Ascending" };
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
      ParentId: libraryId,
      Recursive: "true",
      IncludeItemTypes: type,
      ...sorting,
      Fields: ITEM_FIELDS,
      StartIndex: String(Math.max(0, Math.floor(startIndex))),
      Limit: String(Math.max(1, Math.min(50, Math.floor(limit)))),
      EnableTotalRecordCount: "true",
    }));
    const items = this.items(result).map(sanitizeMediaItem);
    return {
      items,
      totalRecordCount: Math.max(items.length, Math.floor(asNumber(result.TotalRecordCount, items.length))),
    };
  }

  async getLibraryFilterOptions(input: LibraryFilterOptionsInput): Promise<FilterChoicePage> {
    const session = this.requireSession();
    const sessionRevision = this.sessionRevision;
    const assertSession = (): void => {
      if (this.session !== session || this.sessionRevision !== sessionRevision) {
        throw new AppError("SESSION_CHANGED", "The Jellyfin session changed while this request was running.");
      }
    };
    const includeItemTypes = input.type === "Mixed" ? "Movie,Series,Episode,Video" : input.type;
    const query = input.query?.trim() ?? "";
    if (input.kind === "genres") {
      // This endpoint supports both library and user scope on Jellyfin 10.11.
      // Request one extra row so pagination works even if a server omits totals.
      const result = asRecord(await this.request("/Genres", {
        UserId: session.userId,
        ParentId: input.libraryId,
        IncludeItemTypes: includeItemTypes,
        ...(query ? { SearchTerm: query } : {}),
        SortBy: "SortName", SortOrder: "Ascending",
        StartIndex: String(input.startIndex), Limit: String(input.limit + 1),
        EnableImages: "false", EnableTotalRecordCount: "false",
      }, {}, { markUnavailableOnFailure: false }));
      assertSession();
      if (!Array.isArray(result.Items) || result.Items.length > input.limit + 1) {
        throw new AppError("FILTER_OPTIONS_INVALID", "Jellyfin returned an invalid genre list. Try again.");
      }
      const items = new Map<string, FilterChoice>();
      for (const raw of result.Items.slice(0, input.limit)) {
        const label = asString(asRecord(raw).Name).trim();
        if (label && label.length <= 256) items.set(label, { value: label, label });
      }
      const hasMore = result.Items.length > input.limit;
      return { items: [...items.values()], hasMore, nextStartIndex: hasMore ? input.startIndex + input.limit : null };
    }

    const cacheKey = JSON.stringify([input.libraryId, input.type]);
    let cache = this.peopleFilterCache.get(cacheKey);
    if (cache && cache.expiresAt <= Date.now()) {
      this.peopleFilterCache.delete(cacheKey);
      cache = undefined;
    }
    if (!cache) {
      if (this.peopleFilterCache.size >= PEOPLE_FILTER_CACHE_SCOPES) {
        // Never evict a pending index and accidentally start it a second time.
        const evictable = [...this.peopleFilterCache].find(([, value]) => Number.isFinite(value.expiresAt));
        if (!evictable) throw new AppError("FILTER_OPTIONS_BUSY", "People are loading for other libraries. Try again shortly.");
        this.peopleFilterCache.delete(evictable[0]);
      }
      const entry: PeopleFilterCacheEntry = { expiresAt: Infinity, promise: Promise.resolve([]) };
      entry.promise = this.loadLibraryPeople(session.userId, input.libraryId, includeItemTypes, assertSession)
        .then((items) => {
          assertSession();
          entry.expiresAt = Date.now() + PEOPLE_FILTER_CACHE_TTL_MS;
          return items;
        })
        .catch((error: unknown) => {
          if (this.peopleFilterCache.get(cacheKey) === entry) this.peopleFilterCache.delete(cacheKey);
          throw error;
        });
      this.peopleFilterCache.set(cacheKey, entry);
      cache = entry;
    } else {
      this.peopleFilterCache.delete(cacheKey);
      this.peopleFilterCache.set(cacheKey, cache);
    }
    const all = await cache.promise;
    assertSession();
    const normalizedQuery = query.normalize("NFKC").toLocaleLowerCase();
    const matches = normalizedQuery
      ? all.filter((person) => person.label.normalize("NFKC").toLocaleLowerCase().includes(normalizedQuery))
      : all;
    const next = input.startIndex + input.limit;
    const hasMore = next < matches.length;
    return {
      items: matches.slice(input.startIndex, next).map((item) => ({ ...item })),
      hasMore,
      nextStartIndex: hasMore ? next : null,
    };
  }

  private async loadLibraryPeople(
    userId: string,
    libraryId: string,
    includeItemTypes: string,
    assertSession: () => void,
  ): Promise<FilterChoice[]> {
    // Jellyfin 10.11 /Persons has neither ParentId nor StartIndex. A lazy,
    // session-scoped metadata index is needed to offer complete library facets.
    // Only the additional People field is requested, with item images and user
    // data disabled. Only person ids/names are retained from the response.
    const timeout = AbortSignal.timeout(PEOPLE_FILTER_TIMEOUT_MS);
    const people = new Map<string, FilterChoice>();
    const seenItems = new Set<string>();
    let startIndex = 0;
    while (startIndex <= PEOPLE_FILTER_MAX_ITEMS) {
      assertSession();
      timeout.throwIfAborted();
      const limit = Math.min(PEOPLE_FILTER_PAGE_SIZE, PEOPLE_FILTER_MAX_ITEMS - startIndex + 1);
      const result = asRecord(await this.request(`/Users/${encodeURIComponent(userId)}/Items`, {
        ParentId: libraryId, IncludeItemTypes: includeItemTypes, Recursive: "true",
        Fields: "People", EnableImages: "false", EnableUserData: "false", EnableTotalRecordCount: "false",
        SortBy: "SortName", SortOrder: "Ascending",
        StartIndex: String(startIndex), Limit: String(limit),
      }, { signal: AbortSignal.any([timeout, AbortSignal.timeout(15_000)]) }, { markUnavailableOnFailure: false }));
      assertSession();
      if (!Array.isArray(result.Items) || result.Items.length > limit) {
        throw new AppError("FILTER_OPTIONS_INVALID", "Jellyfin returned an invalid people list. Try again.");
      }
      if (startIndex + result.Items.length > PEOPLE_FILTER_MAX_ITEMS) {
        throw new AppError("FILTER_OPTIONS_LIMIT", "This library is too large to load its people list safely.");
      }
      const previousSize = seenItems.size;
      for (const raw of result.Items) {
        const item = asRecord(raw);
        const itemId = safeOpaqueIdentifier(item.Id, 128);
        if (!itemId) throw new AppError("FILTER_OPTIONS_INVALID", "Jellyfin returned an invalid people list. Try again.");
        if (seenItems.has(itemId)) continue;
        seenItems.add(itemId);
        for (const rawPerson of Array.isArray(item.People) ? item.People : []) {
          const person = asRecord(rawPerson);
          const value = safeOpaqueIdentifier(person.Id, 128);
          const label = asString(person.Name).trim();
          if (value && label && label.length <= 256 && !people.has(value)) {
            people.set(value, { value, label });
            if (people.size > PEOPLE_FILTER_MAX_PEOPLE) {
              throw new AppError("FILTER_OPTIONS_LIMIT", "This library is too large to load its people list safely.");
            }
          }
        }
      }
      if (result.Items.length && seenItems.size === previousSize) {
        throw new AppError("FILTER_OPTIONS_INVALID", "Jellyfin repeated a people page. Try again.");
      }
      startIndex += result.Items.length;
      if (result.Items.length < limit) {
        assertSession();
        return [...people.values()].sort((left, right) => left.label.localeCompare(right.label) || left.value.localeCompare(right.value));
      }
    }
    throw new AppError("FILTER_OPTIONS_LIMIT", "This library is too large to load its people list safely.");
  }

  async browse(query: BrowseQuery): Promise<BrowsePage> {
    const session = this.requireSession();
    this.browseController?.abort();
    const controller = new AbortController();
    this.browseController = controller;
    const sorts: Record<BrowseQuery["sort"], { SortBy: string; SortOrder: string }> = {
      "title-ascending": { SortBy: "SortName", SortOrder: "Ascending" },
      "title-descending": { SortBy: "SortName", SortOrder: "Descending" },
      "date-added-descending": { SortBy: "DateCreated,SortName", SortOrder: "Descending" },
      "release-date-descending": { SortBy: "PremiereDate,SortName", SortOrder: "Descending" },
      "release-date-ascending": { SortBy: "PremiereDate,SortName", SortOrder: "Ascending" },
      "rating-descending": { SortBy: "CommunityRating,SortName", SortOrder: "Descending" },
    };
    const loadPage = async (enableTotalRecordCount: boolean): Promise<BrowsePage> => {
      const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
        ...(query.libraryId ? { ParentId: query.libraryId } : {}),
        Recursive: "true",
        IncludeItemTypes: query.type === "Mixed" ? "Movie,Series,Episode,Video" : query.type,
        ...(query.searchTerm ? { SearchTerm: query.searchTerm } : {}),
        ...((query.genres?.length || query.genre) ? { Genres: query.genres?.join("|") ?? query.genre! } : {}),
        ...((query.personIds?.length || query.personId) ? { PersonIds: query.personIds?.join(",") ?? query.personId! } : {}),
        ...(query.officialRatings?.length ? { OfficialRatings: query.officialRatings.join("|") } : {}),
        ...(query.watched === undefined ? {} : { IsPlayed: String(query.watched) }),
        ...(query.favorite === undefined ? {} : { IsFavorite: String(query.favorite) }),
        ...(query.resumable ? { Filters: "IsResumable" } : {}),
        ...(query.minPremiereDate ? { MinPremiereDate: query.minPremiereDate } : {}),
        ...(query.maxPremiereDate ? { MaxPremiereDate: query.maxPremiereDate } : {}),
        ...(query.minCommunityRating === undefined ? {} : { MinCommunityRating: String(query.minCommunityRating) }),
        ...(query.is4K === undefined ? {} : { Is4K: String(query.is4K) }),
        ...sorts[query.sort], Fields: BROWSE_ITEM_FIELDS,
        StartIndex: String(query.startIndex), Limit: String(query.limit),
        EnableTotalRecordCount: String(enableTotalRecordCount),
      }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) }, { markUnavailableOnFailure: false }));
      const items = this.items(result).map(sanitizeMediaItem);
      const totalRecordCount = enableTotalRecordCount
        ? Math.max(items.length, Math.floor(asNumber(result.TotalRecordCount, items.length)))
        : -1;
      return { items, totalRecordCount };
    };
    const wantsTotalRecordCount = query.enableTotalRecordCount !== false;
    try {
      try {
        return await loadPage(wantsTotalRecordCount);
      } catch (error) {
        const retryWithoutCount = wantsTotalRecordCount
          && error instanceof AppError
          && (error.code === "REQUEST_TIMEOUT"
            || error.code === "BROWSE_REQUEST_FAILED"
            || (error.code === "JELLYFIN_REQUEST_FAILED" && (error.status ?? 0) >= 500));
        if (!retryWithoutCount) throw error;
        logger.warn("Jellyfin library count failed; retrying the bounded page without an exact total.", {
          libraryId: query.libraryId ?? null,
          startIndex: query.startIndex,
          errorCode: error.code,
        });
        return await loadPage(false);
      }
    } finally {
      if (this.browseController === controller) this.browseController = null;
    }
  }

  async getPersonMediaResults(personId: string): Promise<PersonMediaResult[]> {
    const [movies, series, episodes] = await Promise.all([
      this.getAllPersonItems(personId, "Movie"),
      this.getAllPersonItems(personId, "Series"),
      this.getAllPersonItems(personId, "Episode"),
    ]);
    const seriesIds = [...new Set(episodes.map((item) => item.seriesId).filter((id): id is string => Boolean(id)))];
    const resolved = new Map<string, MediaItem>();
    for (let offset = 0; offset < seriesIds.length; offset += 50) {
      const items = await this.getItemsByIds(seriesIds.slice(offset, offset + 50));
      for (const item of items) if (item.type === "Series") resolved.set(item.id, item);
    }
    return groupPersonMediaResults(groupMovieVersions(movies), series, episodes, resolved);
  }

  private async getAllPersonItems(personId: string, type: "Movie" | "Series" | "Episode"): Promise<MediaItem[]> {
    const session = this.requireSession();
    const found = new Map<string, MediaItem>();
    let startIndex = 0;
    let total = Number.MAX_SAFE_INTEGER;
    while (startIndex < total && startIndex < 100_000) {
      const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
        Recursive: "true", IncludeItemTypes: type, PersonIds: personId,
        SortBy: "SortName", SortOrder: "Ascending", Fields: ITEM_FIELDS,
        StartIndex: String(startIndex), Limit: "100", EnableTotalRecordCount: "true",
      }));
      const items = this.items(result).map(sanitizeMediaItem);
      total = Math.max(items.length, Math.floor(asNumber(result.TotalRecordCount, items.length)));
      for (const item of items) found.set(item.id, item);
      if (!items.length) break;
      startIndex += items.length;
    }
    return [...found.values()];
  }

  private async getItemsByIds(ids: string[]): Promise<MediaItem[]> {
    if (!ids.length) return [];
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
      Ids: ids.join(","), IncludeItemTypes: "Series", Fields: ITEM_FIELDS, Limit: String(ids.length),
    }));
    return this.items(result).map(sanitizeMediaItem);
  }

  async search(query: string): Promise<MediaItem[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
      SearchTerm: query,
      Recursive: "true",
      IncludeItemTypes: "Movie,Series,Episode",
      Fields: ITEM_FIELDS,
      Limit: "180",
    }));
    return groupMovieVersions(this.items(result).map(sanitizeMediaItem)).slice(0, 60);
  }

  async getDetails(itemId: string): Promise<MediaItem> {
    const session = this.requireSession();
    return sanitizeMediaItem(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}`, { Fields: ITEM_FIELDS }));
  }

  async getMediaSegments(itemId: string, signal?: AbortSignal): Promise<PlaybackMediaSegment[]> {
    let result: unknown;
    try {
      result = await this.request(`/MediaSegments/${encodeURIComponent(itemId)}`, {}, { signal });
    } catch (error) {
      if (error instanceof AppError && (error.status === 404 || error.status === 405)) return [];
      throw error;
    }
    return sanitizeMediaSegments(result);
  }

  async getTrickplayMetadata(itemId: string, signal?: AbortSignal): Promise<unknown> {
    const session = this.requireSession();
    const result = asRecord(await this.request(
      `/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}`,
      { Fields: "Trickplay" },
      { signal },
    ));
    return result.Trickplay;
  }

  async getSeasons(seriesId: string): Promise<MediaItem[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Shows/${encodeURIComponent(seriesId)}/Seasons`, { UserId: session.userId, Fields: ITEM_FIELDS }));
    return this.items(result).map(sanitizeMediaItem);
  }

  async getEpisodes(seriesId: string, seasonId: string): Promise<MediaItem[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request(`/Shows/${encodeURIComponent(seriesId)}/Episodes`, {
      UserId: session.userId,
      SeasonId: seasonId,
      Fields: ITEM_FIELDS,
    }));
    return this.items(result).map(sanitizeMediaItem);
  }

  async getCompanionEpisodesPage(seriesId: string, startIndex: number, limit: number): Promise<{ items: MediaItem[]; nextOffset: number | null }> {
    if (!Number.isSafeInteger(startIndex) || startIndex < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new AppError("INVALID_EPISODE_PAGE", "The episode page is invalid.", 400);
    }
    const session = this.requireSession();
    let result: JsonRecord;
    try {
      // Jellyfin's whole-series endpoint retains season/aired-special ordering
      // and pages before building DTOs. Avoid fetching every season and all its
      // playback metadata just to show a small page on the phone.
      result = asRecord(await this.request(`/Shows/${encodeURIComponent(seriesId)}/Episodes`, {
        UserId: session.userId,
        StartIndex: String(startIndex),
        Limit: String(limit + 1),
        Fields: "PrimaryImageAspectRatio",
        EnableUserData: "false",
        EnableImageTypes: "Primary",
        ImageTypeLimit: "1",
      }, { signal: AbortSignal.timeout(10_000) }, { markUnavailableOnFailure: false }));
    } catch (error) {
      if (error instanceof AppError && (error.code === "BROWSE_REQUEST_FAILED" || error.code === "REQUEST_TIMEOUT")) {
        throw new AppError("EPISODE_PAGE_UNAVAILABLE", "Episodes could not be loaded from Jellyfin. Please try again.", 503);
      }
      throw error;
    }
    if (!Array.isArray(result.Items) || result.Items.length > limit + 1
      || result.Items.some((item) => asRecord(item).Type !== "Episode" || !asString(asRecord(item).Id))) {
      throw new AppError("EPISODE_PAGE_INVALID", "Jellyfin returned an invalid episode page. Please try again.", 502);
    }
    return {
      items: result.Items.slice(0, limit).map(sanitizeMediaItem),
      nextOffset: result.Items.length > limit ? startIndex + limit : null,
    };
  }

  async getSeriesEpisodesPage(seriesId: string, startIndex: number, limit = 200): Promise<SeriesEpisodesPage> {
    if (!Number.isSafeInteger(startIndex) || startIndex < 0 || !Number.isSafeInteger(limit) || limit !== 200) {
      throw new AppError("INVALID_EPISODE_PAGE", "The Smart Download episode page is invalid.", 400);
    }
    const session = this.requireSession();
    const sessionRevision = this.getAuthenticatedSocketContext().sessionRevision;
    const result = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items`, {
      ParentId: seriesId,
      Recursive: "true",
      IncludeItemTypes: "Episode",
      IsVirtualItem: "false",
      SortBy: "ParentIndexNumber,IndexNumber,SortName",
      SortOrder: "Ascending",
      Fields: ITEM_FIELDS,
      StartIndex: String(startIndex),
      Limit: String(limit),
      EnableTotalRecordCount: "true",
    }));
    const totalRecordCount = Number(result.TotalRecordCount);
    if (!Number.isSafeInteger(totalRecordCount) || totalRecordCount < 0) {
      throw new AppError("EPISODE_ENUMERATION_INVALID", "Jellyfin returned an invalid episode count.", 502);
    }
    if (this.getAuthenticatedSocketContext().sessionRevision !== sessionRevision) {
      throw new AppError("SESSION_CHANGED", "The Jellyfin session changed while episodes were loading.", 409);
    }
    return {
      items: this.items(result).map(sanitizeMediaItem),
      startIndex,
      totalRecordCount,
      sessionRevision,
    };
  }

  async getLiveTvStatus(): Promise<LiveTvStatus> {
    try {
      const session = this.requireSession();
      const [info, channels] = await Promise.all([
        this.request("/LiveTv/Info"),
        this.request("/LiveTv/Channels", { UserId: session.userId, Limit: "1", EnableTotalRecordCount: "false" }),
      ]);
      const channelCount = this.items(asRecord(channels)).length;
      const raw = asRecord(info);
      return {
        availability: channelCount > 0 ? "available" : "not-configured",
        hasGuide: channelCount > 0,
        canManageRecordings: raw.IsEnabled !== false,
        message: channelCount > 0 ? null : "Configure a supported tuner and guide in Jellyfin to start watching Live TV.",
      };
    } catch (error) {
      if (error instanceof AppError && (error.status === 401 || error.status === 403)) {
        return { availability: "forbidden", hasGuide: false, canManageRecordings: false, message: "This Jellyfin user does not have Live TV permission." };
      }
      return { availability: "offline", hasGuide: false, canManageRecordings: false, message: "Live TV could not be reached on the Jellyfin server." };
    }
  }

  private async getAllLiveTvChannels(addCurrentProgram: boolean): Promise<LiveTvChannel[]> {
    const session = this.requireSession();
    const channels = new Map<string, LiveTvChannel>();
    let startIndex = 0;
    let rawItemsReceived = 0;
    let pagesFetched = 0;
    let totalRecordCount: number | null = null;
    let previousPageIdentity = "";
    while (true) {
      const result = asRecord(await this.request("/LiveTv/Channels", {
        UserId: session.userId,
        StartIndex: String(startIndex),
        Limit: String(LIVE_TV_CHANNEL_PAGE_SIZE),
        AddCurrentProgram: String(addCurrentProgram),
        Fields: "ChannelInfo,PrimaryImageAspectRatio,Genres,Tags",
        EnableTotalRecordCount: "true",
      }));
      const rawItems = this.items(result);
      pagesFetched += 1;
      rawItemsReceived += rawItems.length;
      if (typeof result.TotalRecordCount === "number" && Number.isSafeInteger(result.TotalRecordCount) && result.TotalRecordCount >= 0) {
        totalRecordCount = result.TotalRecordCount;
      }
      const page = rawItems.map(sanitizeLiveTvChannel).filter((channel) => channel.id);
      const pageIdentity = page.map((channel) => channel.id).join("\u0000");
      if (pageIdentity && pageIdentity === previousPageIdentity) {
        logger.warn("Jellyfin repeated a Live TV channel page; stopping pagination safely.", { startIndex, pageSize: LIVE_TV_CHANNEL_PAGE_SIZE, pagesFetched });
        break;
      }
      previousPageIdentity = pageIdentity;
      for (const channel of page) channels.set(channel.id, channel);
      startIndex += rawItems.length;
      if (rawItems.length === 0 || rawItems.length < LIVE_TV_CHANNEL_PAGE_SIZE) break;
      if (totalRecordCount !== null && startIndex >= totalRecordCount) break;
    }
    const sorted = [...channels.values()].sort((left, right) => {
      const leftKey = left.number ?? left.name;
      const rightKey = right.number ?? right.name;
      return leftKey.localeCompare(rightKey, undefined, { numeric: true, sensitivity: "base" }) || left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    });
    const numbered = sorted.filter((channel) => channel.number && /\d/.test(channel.number));
    const diagnostics = {
      jellyfinTotalRecordCount: totalRecordCount,
      pageSize: LIVE_TV_CHANNEL_PAGE_SIZE,
      pagesFetched,
      rawItemsReceived,
      uniqueChannelsLoaded: sorted.length,
      lowestNumericChannel: numbered[0]?.number ?? null,
      highestNumericChannel: numbered[numbered.length - 1]?.number ?? null,
    };
    logger.info("Live TV channel pagination completed.", diagnostics);
    if (sorted.length < Math.floor(EXPECTED_UPSTREAM_CHANNEL_COUNT * 0.9)) {
      logger.warn("Jellyfin reports substantially fewer Live TV channels than the expected upstream lineup; Seeing Stone will not fabricate missing channels.", { ...diagnostics, expectedUpstreamChannelCount: EXPECTED_UPSTREAM_CHANNEL_COUNT });
    }
    return sorted;
  }

  async getLiveTvChannels(): Promise<LiveTvChannel[]> {
    const revision = this.getAuthenticatedSocketContext().sessionRevision;
    const channels = await this.getAllLiveTvChannels(false);
    if (this.sessionRevision !== revision) throw new AppError("SESSION_CHANGED", "The Jellyfin session changed.", 409);
    return channels;
  }

  async getLiveTvChannelPrograms(channelId: string, startUtc: string, endUtc: string): Promise<LiveTvProgram[]> {
    const revision = this.getAuthenticatedSocketContext().sessionRevision;
    const programs = await this.getAllLiveTvPrograms(startUtc, endUtc, channelId);
    if (this.sessionRevision !== revision) throw new AppError("SESSION_CHANGED", "The Jellyfin session changed.", 409);
    return programs.filter((program) => program.channelId === channelId);
  }

  private async getAllLiveTvPrograms(startUtc: string, endUtc: string, channelId?: string): Promise<LiveTvProgram[]> {
    const session = this.requireSession();
    const programs = new Map<string, LiveTvProgram>();
    const pageSize = 1000;
    let startIndex = 0;
    let totalRecordCount: number | null = null;
    let previousPageIdentity = "";
    while (true) {
      const result = asRecord(await this.request("/LiveTv/Programs", {
        UserId: session.userId,
        ...(channelId ? { ChannelIds: channelId, MinEndDate: startUtc } : { MinStartDate: startUtc }),
        MaxStartDate: endUtc,
        StartIndex: String(startIndex),
        Limit: String(pageSize),
        SortBy: "StartDate",
        SortOrder: "Ascending",
        Fields: "Overview,Genres,Tags",
        EnableTotalRecordCount: "true",
      }));
      const rawItems = this.items(result);
      if (typeof result.TotalRecordCount === "number" && Number.isSafeInteger(result.TotalRecordCount) && result.TotalRecordCount >= 0) totalRecordCount = result.TotalRecordCount;
      const page = rawItems.map(sanitizeLiveTvProgram).filter((program) => program.id && program.channelId && Date.parse(program.endUtc) > Date.parse(program.startUtc));
      const pageIdentity = page.map((program) => program.id).join("\u0000");
      if (pageIdentity && pageIdentity === previousPageIdentity) {
        logger.warn("Jellyfin repeated a Live TV program page; stopping pagination safely.", { startIndex, pageSize });
        break;
      }
      previousPageIdentity = pageIdentity;
      for (const program of page) programs.set(program.id, program);
      startIndex += rawItems.length;
      if (rawItems.length === 0 || rawItems.length < pageSize) break;
      if (totalRecordCount !== null && startIndex >= totalRecordCount) break;
    }
    return [...programs.values()].sort((left, right) => Date.parse(left.startUtc) - Date.parse(right.startUtc));
  }

  async getLiveTvGuide(startUtc: string, endUtc: string): Promise<LiveTvGuide> {
    this.liveTvSearchCache = null;
    const status = await this.getLiveTvStatus();
    if (status.availability !== "available") return { status, channels: [], programs: [], windowStartUtc: startUtc, windowEndUtc: endUtc };
    const [channels, programs] = await Promise.all([
      this.getAllLiveTvChannels(true),
      this.getAllLiveTvPrograms(startUtc, endUtc),
    ]);
    return { status, channels, programs, windowStartUtc: startUtc, windowEndUtc: endUtc };
  }

  async getLiveTvProgramSearch(query: string): Promise<LiveTvProgramSearch> {
    const cache = await this.getLiveTvSearchCache();
    const matches = searchLiveTvGuide(query, cache.channels, cache.programs);
    return { channels: matches.channels.slice(0, 100), programs: matches.programs.slice(0, 300), horizonStartUtc: cache.horizonStartUtc, horizonEndUtc: cache.horizonEndUtc, truncated: cache.truncated };
  }

  private async getLiveTvSearchCache(): Promise<LiveTvSearchCache> {
    const now = Date.now();
    if (this.liveTvSearchCache && this.liveTvSearchCache.expiresAt > now) return this.liveTvSearchCache;
    if (this.liveTvSearchCachePromise) return this.liveTvSearchCachePromise;
    this.liveTvSearchCachePromise = (async () => {
      const session = this.requireSession();
      const sessionRevision = this.sessionRevision;
      const windowStart = Math.floor(now / (30 * 60_000)) * 30 * 60_000 - 30 * 60_000;
      const horizonStartUtc = new Date(windowStart).toISOString();
      const horizonEndUtc = new Date(windowStart + LIVE_TV_SEARCH_HORIZON_MS).toISOString();
      const channels = await this.getAllLiveTvChannels(true);
      const programs: LiveTvProgram[] = [];
      let total = Number.POSITIVE_INFINITY;
      let truncated = false;
      for (let page = 0; page < LIVE_TV_SEARCH_MAX_PAGES && programs.length < total; page += 1) {
        const result = asRecord(await this.request("/LiveTv/Programs", {
          UserId: session.userId, MinStartDate: horizonStartUtc, MaxStartDate: horizonEndUtc,
          StartIndex: String(page * LIVE_TV_SEARCH_PAGE_SIZE), Limit: String(LIVE_TV_SEARCH_PAGE_SIZE),
          SortBy: "StartDate", SortOrder: "Ascending", Fields: "Overview,Genres,Tags", EnableTotalRecordCount: "true",
        }));
        const entries = this.items(result).map(sanitizeLiveTvProgram)
          .filter((program) => program.id && program.channelId && Date.parse(program.endUtc) > Date.parse(program.startUtc));
        programs.push(...entries);
        // Older/third-party Live TV providers occasionally omit the total. In
        // that case, continue until the short final page rather than treating
        // the unknown value as an empty result set.
        const reportedTotal = asNumber(result.TotalRecordCount);
        total = reportedTotal > 0 ? reportedTotal : Number.POSITIVE_INFINITY;
        if (entries.length < LIVE_TV_SEARCH_PAGE_SIZE) break;
        if (page === LIVE_TV_SEARCH_MAX_PAGES - 1 && programs.length < total) truncated = true;
      }
      if (sessionRevision !== this.sessionRevision) throw new AppError("SESSION_CHANGED", "Your Jellyfin session changed while the guide search was loading.");
      const value: LiveTvSearchCache = {
        expiresAt: Date.now() + LIVE_TV_SEARCH_TTL_MS,
        channels,
        programs,
        horizonStartUtc,
        horizonEndUtc,
        truncated,
      };
      this.liveTvSearchCache = value;
      return value;
    })().finally(() => { this.liveTvSearchCachePromise = null; });
    return this.liveTvSearchCachePromise;
  }

  async getLiveTvRecordings(startIndex = 0, limit = 200): Promise<LiveTvRecording[]> {
    const session = this.requireSession();
    const result = asRecord(await this.request("/LiveTv/Recordings", {
      UserId: session.userId, StartIndex: String(startIndex), Limit: String(limit), Fields: ITEM_FIELDS,
    }));
    return this.items(result).map((raw) => {
      const value = asRecord(raw);
      const item = sanitizeMediaItem(raw);
      const safeName = safeLiveTvText(value.Name, "Recording", 1024);
      return {
        id: item.id,
        name: safeName,
        channelName: safeLiveTvText(value.ChannelName, "", 1024) || null,
        // Completed recordings are BaseItemDto objects. Unlike guide programs
        // and timers, Jellyfin commonly omits StartDate and supplies the
        // recording timestamp as DateCreated.
        startUtc: firstValidIsoDate(value.StartDate, value.DateCreated, value.PremiereDate),
        endUtc: firstValidIsoDate(value.EndDate),
        status: safeDiagnosticPhrase(value.Status, 64) ?? "Completed",
        item: { ...item, name: safeName },
      };
    }).filter((recording) => recording.id);
  }

  async getLiveTvTimers(): Promise<LiveTvTimer[]> {
    return this.items(asRecord(await this.request("/LiveTv/Timers"))).map(sanitizeLiveTvTimer).filter((timer) => timer.id);
  }

  async getLiveTvSeriesTimers(): Promise<LiveTvSeriesTimer[]> {
    return this.items(asRecord(await this.request("/LiveTv/SeriesTimers"))).map(sanitizeLiveTvSeriesTimer).filter((timer) => timer.id);
  }

  private mergeTimerOptions(base: JsonRecord, options: LiveTvScheduleOptions): JsonRecord {
    const body: JsonRecord = {};
    const allowedDefaults = [
      "ProgramId", "ChannelId", "Name", "StartDate", "EndDate", "SeriesId", "IsMovie", "IsSeries",
      "PrePaddingSeconds", "PostPaddingSeconds", "IsPrePaddingRequired", "IsPostPaddingRequired",
      "RecordNewOnly", "RecordAnyChannel", "RecordAnyTime", "Days", "KeepUpTo", "KeepUntil",
    ];
    for (const key of allowedDefaults) if (base[key] !== undefined) body[key] = base[key];
    // Jellyfin routes timer creation through the internal Live TV service named
    // by its own defaults. Keep that private routing value main-side, while
    // validating it and excluding all other raw provider fields.
    const serviceName = safeDiagnosticPhrase(base.ServiceName, 128);
    if (serviceName) body.ServiceName = serviceName;
    if (options.recordNewOnly !== undefined) body.RecordNewOnly = options.recordNewOnly;
    if (options.recordAnyChannel !== undefined) body.RecordAnyChannel = options.recordAnyChannel;
    if (options.recordAnyTime !== undefined) body.RecordAnyTime = options.recordAnyTime;
    if (options.daysOfWeek !== undefined) body.Days = [...options.daysOfWeek];
    if (options.prePaddingSeconds !== undefined) body.PrePaddingSeconds = options.prePaddingSeconds;
    if (options.postPaddingSeconds !== undefined) body.PostPaddingSeconds = options.postPaddingSeconds;
    if (options.keepUpTo !== undefined) body.KeepUpTo = options.keepUpTo;
    return body;
  }

  async createLiveTvRecording(programId: string, series: boolean, options: LiveTvScheduleOptions = {}): Promise<void> {
    const revision = this.sessionRevision;
    const endpoint = series ? "/LiveTv/SeriesTimers" : "/LiveTv/Timers";
    const defaults = asRecord(await this.request("/LiveTv/Timers/Defaults", { ProgramId: programId }));
    if (this.sessionRevision !== revision) throw new AppError("SESSION_CHANGED", "The Jellyfin session changed.", 409);
    const body = this.mergeTimerOptions({ ...defaults, ProgramId: programId }, options);
    await this.request(endpoint, {}, { method: "POST", body: JSON.stringify(body) });
  }

  async recordCurrentLiveTvProgram(channelId: string): Promise<LiveTvCurrentRecording> {
    const now = new Date().toISOString();
    const programs = await this.getLiveTvChannelPrograms(channelId, now, now);
    const receivedAt = Date.now();
    const program = programs.find(({ startUtc, endUtc }) => Date.parse(startUtc) <= receivedAt && receivedAt < Date.parse(endUtc));
    if (!program) throw new AppError("LIVE_TV_NO_CURRENT_PROGRAM", "The Jellyfin guide has no program airing on this channel.", 404);
    if (!program.timerId) await this.createLiveTvRecording(program.id, false);
    return { programId: program.id, programName: program.name, endUtc: program.endUtc, alreadyScheduled: Boolean(program.timerId) };
  }

  async updateLiveTvSchedule(id: string, series: boolean, options: LiveTvScheduleOptions): Promise<void> {
    const endpoint = series ? "/LiveTv/SeriesTimers" : "/LiveTv/Timers";
    const current = asRecord(await this.request(`${endpoint}/${encodeURIComponent(id)}`));
    await this.request(`${endpoint}/${encodeURIComponent(id)}`, {}, {
      method: "POST", body: JSON.stringify({ Id: id, ...this.mergeTimerOptions(current, options) }),
    });
  }

  async cancelLiveTvSchedule(id: string, series: boolean): Promise<void> {
    const endpoint = series ? "/LiveTv/SeriesTimers" : "/LiveTv/Timers";
    await this.request(`${endpoint}/${encodeURIComponent(id)}`, {}, { method: "DELETE" });
  }

  async deleteLiveTvRecording(recordingId: string): Promise<void> {
    await this.request(`/Items/${encodeURIComponent(recordingId)}`, {}, { method: "DELETE" });
  }

  async getMediaSourceCapabilities(itemId: string, signal?: AbortSignal): Promise<MediaSourceCapabilities> {
    return mediaSourceCapabilities(itemId, await this.requestPlaybackInfo(itemId, signal));
  }

  async getMovieVersions(requestedItemIds: string[]): Promise<MediaVersion[]> {
    const itemIds = [...new Set(requestedItemIds)].slice(0, 32);
    if (!itemIds.length) throw new AppError("MOVIE_VERSION_INVALID", "No movie version was requested.", 400);
    const items = await Promise.all(itemIds.map((itemId) => this.getDetails(itemId)));
    if (items.some((item) => item.type !== "Movie")) {
      throw new AppError("MOVIE_VERSION_INVALID", "Version selection is available only for movies.", 400);
    }
    if (items.length > 1 && groupMovieVersions(items).length !== 1) {
      throw new AppError("MOVIE_VERSION_IDENTITY_MISMATCH", "Those movie versions do not share an authoritative identity.", 409);
    }
    const capabilities = await Promise.all(items.map((item) => this.getMediaSourceCapabilities(item.id)));
    return capabilities.flatMap((entry, index) => versionsFromCapabilities(entry)
      .filter((version) => version.supportsDirectPlay || version.supportsDirectStream || version.supportsTranscoding)
      .map((version) => ({ ...version, runtimeTicks: items[index].runTimeTicks })));
  }

  async getPlaybackSourceInfo(itemId: string, signal?: AbortSignal): Promise<PlaybackSourceInfo> {
    const result = await this.requestPlaybackInfo(itemId, signal);
    const rawSources = Array.isArray(result.MediaSources) ? result.MediaSources.map(asRecord) : [];
    return {
      capabilities: mediaSourceCapabilities(itemId, result),
      playSessionId: safeOpaqueIdentifier(result.PlaySessionId),
      liveStreamId: safeOpaqueIdentifier(rawSources[0]?.LiveStreamId),
      negotiatedSources: rawSources.map((source) => ({
        sourceId: safeOpaqueIdentifier(source.Id) ?? "",
        directStreamUrl: mainOnlyStreamUrl(source.DirectStreamUrl),
        transcodingUrl: mainOnlyStreamUrl(source.TranscodingUrl),
      })).filter((source) => source.sourceId),
    };
  }

  private async requestPlaybackInfo(itemId: string, signal?: AbortSignal): Promise<JsonRecord> {
    const session = this.requireSession();
    return asRecord(await this.request(`/Items/${encodeURIComponent(itemId)}/PlaybackInfo`, {
      UserId: session.userId,
    }, {
      method: "POST",
      body: JSON.stringify({
        UserId: session.userId,
        DeviceProfile: seeingStoneMpvDeviceProfile(),
        EnableDirectPlay: true,
        EnableDirectStream: true,
        EnableTranscoding: true,
        AllowVideoStreamCopy: true,
        AllowAudioStreamCopy: true,
        MaxAudioChannels: 8,
        AutoOpenLiveStream: true,
      }),
      signal,
    }));
  }

  async getTrailerUrl(itemId: string): Promise<string | null> {
    const session = this.requireSession();
    const raw = asRecord(await this.request(`/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}`, { Fields: "RemoteTrailers" }));
    for (const value of Array.isArray(raw.RemoteTrailers) ? raw.RemoteTrailers : []) {
      const candidate = asString(asRecord(value).Url);
      try {
        const url = new URL(candidate);
        if (url.protocol === "https:" || url.protocol === "http:") return url.toString();
      } catch { /* Ignore malformed server metadata. */ }
    }
    return null;
  }

  async openTrailer(itemId: string): Promise<boolean> {
    const url = await this.getTrailerUrl(itemId);
    if (!url) return false;
    await this.openExternal(url);
    return true;
  }

  async fetchArtwork(itemId: string, kind: string, options: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const index = kind === "Backdrop" ? "/0" : "";
    const headersController = new AbortController();
    const requestSignal = signal
      ? AbortSignal.any([signal, headersController.signal])
      : headersController.signal;
    const timeout = setTimeout(() => headersController.abort(), 15000);
    try {
      return await this.fetchAuthenticated(
        `/Items/${encodeURIComponent(itemId)}/Images/${encodeURIComponent(kind)}${index}`,
        options,
        { signal: requestSignal },
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  async fetchTrickplayTile(itemId: string, mediaSourceId: string, width: number, index: number, signal?: AbortSignal): Promise<Response> {
    return this.fetchAuthenticated(
      `/Videos/${encodeURIComponent(itemId)}/Trickplay/${encodeURIComponent(String(width))}/${encodeURIComponent(String(index))}.jpg`,
      { mediaSourceId },
      { signal },
    );
  }

  async fetchStaticStream(itemId: string, mediaSourceId: string, range?: string, signal?: AbortSignal, liveStreamId?: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    if (range) headers.Range = range;
    const headersController = new AbortController();
    const requestSignal = signal
      ? AbortSignal.any([signal, headersController.signal])
      : headersController.signal;
    const timeout = setTimeout(() => headersController.abort(), 15000);
    try {
      return await this.fetchAuthenticated(`/Videos/${encodeURIComponent(itemId)}/stream`, {
        static: "true",
        mediaSourceId,
        ...(liveStreamId ? { liveStreamId } : {}),
      }, { headers, signal: requestSignal });
    } finally {
      clearTimeout(timeout);
    }
  }

  async fetchDirectStream(
    itemId: string,
    mediaSourceId: string,
    playSessionId: string,
    startTimeTicks: number,
    signal?: AbortSignal,
    liveStreamId?: string | null,
  ): Promise<Response> {
    return this.fetchAuthenticated(`/Videos/${encodeURIComponent(itemId)}/stream`, {
      static: "false",
      container: "mp4",
      mediaSourceId,
      deviceId: this.identity.deviceId,
      playSessionId,
      startTimeTicks: String(Math.max(0, Math.floor(startTimeTicks))),
      copyTimestamps: "false",
      enableAutoStreamCopy: "true",
      allowVideoStreamCopy: "true",
      allowAudioStreamCopy: "true",
      context: "Streaming",
      ...(liveStreamId ? { liveStreamId } : {}),
    }, { signal });
  }

  async fetchExternalSubtitle(
    itemId: string,
    mediaSourceId: string,
    streamIndex: number,
    format: ExternalSubtitleFormat,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!Number.isSafeInteger(streamIndex) || streamIndex < 0) {
      throw new AppError("INVALID_SUBTITLE_STREAM", "That subtitle stream is unavailable.", 422);
    }
    if (!["srt", "ass", "ssa", "vtt"].includes(format)) {
      throw new AppError("INVALID_SUBTITLE_FORMAT", "That subtitle format is unavailable.", 422);
    }
    return this.fetchAuthenticated(
      `/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${streamIndex}/Stream.${format}`,
      {},
      { signal },
    );
  }

  async fetchTranscodedStream(
    itemId: string,
    mediaSourceId: string,
    playSessionId: string,
    startTimeTicks: number,
    signal?: AbortSignal,
    liveStreamId?: string | null,
  ): Promise<Response> {
    const headersController = new AbortController();
    const requestSignal = signal
      ? AbortSignal.any([signal, headersController.signal])
      : headersController.signal;
    // Starting ffmpeg can take longer than an ordinary API response, while
    // the caller's signal remains authoritative for the response body.
    const timeout = setTimeout(() => headersController.abort(), 45000);
    try {
      return await this.fetchAuthenticated(`/Videos/${encodeURIComponent(itemId)}/stream.mp4`, {
        static: "false",
        mediaSourceId,
        deviceId: this.identity.deviceId,
        playSessionId,
        startTimeTicks: String(Math.max(0, Math.floor(startTimeTicks))),
        copyTimestamps: "false",
        videoCodec: "h264",
        audioCodec: "aac",
        audioBitRate: "256000",
        audioChannels: "2",
        maxAudioChannels: "2",
        transcodingMaxAudioChannels: "2",
        videoBitRate: "40000000",
        maxVideoBitDepth: "8",
        requireAvc: "true",
        enableAutoStreamCopy: "true",
        allowVideoStreamCopy: "true",
        allowAudioStreamCopy: "true",
        context: "Streaming",
        transcodeReasons: "ContainerNotSupported",
        ...(liveStreamId ? { liveStreamId } : {}),
      }, { signal: requestSignal });
    } finally {
      clearTimeout(timeout);
    }
  }

  async fetchNegotiatedLiveStream(value: string, signal?: AbortSignal): Promise<Response> {
    const session = this.requireSession();
    const server = new URL(session.serverUrl);
    let target: URL;
    try {
      target = new URL(value, `${session.serverUrl}/`);
    } catch {
      throw new AppError("INVALID_LIVE_TV_STREAM", "Jellyfin returned an invalid Live TV stream.", 502);
    }
    if (!['http:', 'https:'].includes(target.protocol)
      || target.origin !== server.origin
      || target.username
      || target.password) {
      throw new AppError("INVALID_LIVE_TV_STREAM", "Jellyfin returned an unauthorized Live TV stream.", 502);
    }
    const serverBasePath = server.pathname.replace(/\/$/, "");
    if (serverBasePath && serverBasePath !== "/"
      && target.pathname !== serverBasePath
      && !target.pathname.startsWith(`${serverBasePath}/`)) {
      throw new AppError("INVALID_LIVE_TV_STREAM", "Jellyfin returned an unauthorized Live TV stream.", 502);
    }
    for (const key of [...target.searchParams.keys()]) {
      if (/^(?:api[_-]?key|token|x-emby-token)$/i.test(key)) target.searchParams.delete(key);
    }
    target.hash = "";
    const relativePath = serverBasePath && serverBasePath !== "/"
      ? target.pathname.slice(serverBasePath.length) || "/"
      : target.pathname;
    return this.fetchAuthenticated(`${relativePath}${target.search}`, {}, { signal });
  }

  async closeLiveStream(liveStreamId: string): Promise<void> {
    if (!safeOpaqueIdentifier(liveStreamId)) return;
    await this.request("/LiveStreams/Close", { liveStreamId }, { method: "POST" });
  }

  async reportAuthoritativePlayback(event: {
    kind: "start" | "progress" | "stop";
    itemId: string;
    mediaSourceId: string;
    playMethod: "DirectPlay" | "DirectStream" | "Transcode";
    playSessionId: string;
    positionTicks: number;
    paused: boolean;
    canSeek: boolean;
    audioStreamIndex: number | null;
    subtitleStreamIndex: number | null;
    liveStreamId?: string | null;
  }): Promise<void> {
    const endpoint = event.kind === "start"
      ? "/Sessions/Playing"
      : event.kind === "progress"
        ? "/Sessions/Playing/Progress"
        : "/Sessions/Playing/Stopped";
    await this.request(endpoint, {}, {
      method: "POST",
      body: JSON.stringify({
        ItemId: event.itemId,
        MediaSourceId: event.mediaSourceId,
        PlaySessionId: event.playSessionId,
        PositionTicks: Math.max(0, Math.floor(event.positionTicks)),
        ...(event.liveStreamId && safeOpaqueIdentifier(event.liveStreamId) ? { LiveStreamId: event.liveStreamId } : {}),
        ...(event.kind === "stop" ? {} : {
          IsPaused: event.paused,
          PlayMethod: event.playMethod,
          CanSeek: event.canSeek,
          AudioStreamIndex: event.audioStreamIndex,
          SubtitleStreamIndex: event.subtitleStreamIndex,
        }),
      }),
    });
  }

  async synchronizeOfflinePlayback(input: {
    itemId: string;
    actionKind: PlaybackActionKind;
    positionTicks: number;
    watched: boolean;
  }): Promise<void> {
    const itemPath = `/UserPlayedItems/${encodeURIComponent(input.itemId)}`;
    const reportStopped = async (): Promise<void> => {
      await this.request("/Sessions/Playing/Stopped", {}, {
        method: "POST",
        body: JSON.stringify({
          ItemId: input.itemId,
          PositionTicks: Math.max(0, Math.floor(input.positionTicks)),
        }),
      });
    };
    if (input.actionKind === "completed") {
      await reportStopped();
      await this.request(itemPath, {}, { method: "POST" });
      return;
    }
    if (input.actionKind === "mark_watched") {
      await this.request(itemPath, {}, { method: "POST" });
      return;
    }
    if (input.actionKind === "start_over"
      || input.actionKind === "replay"
      || input.actionKind === "mark_unwatched") {
      await this.request(itemPath, {}, { method: "DELETE" });
      if (input.actionKind !== "mark_unwatched" && input.positionTicks > 0) await reportStopped();
      return;
    }
    await reportStopped();
  }

  private async request(
    path: string,
    params: Record<string, string> = {},
    init: RequestInit = {},
    options: AuthenticatedRequestOptions = {},
  ): Promise<unknown> {
    const expectedSession = this.session;
    const expectedController = this.sessionController;
    const response = await this.fetchAuthenticated(path, params, init, options);
    if (response.status === 204) return null;
    const result = await response.json();
    if (this.session !== expectedSession || this.sessionController !== expectedController) {
      throw new AppError("SESSION_CHANGED", "The Jellyfin session changed while this request was running.");
    }
    return result;
  }

  private async fetchAuthenticated(
    path: string,
    params: Record<string, string> = {},
    init: RequestInit = {},
    options: AuthenticatedRequestOptions = {},
  ): Promise<Response> {
    const session = this.requireSession();
    const sessionController = this.sessionController;
    const sessionRevision = this.sessionRevision;
    const requestSequence = ++this.requestMeasurementSequence;
    const startedAt = this.connectionClock.monotonicNow();
    const markUnavailableOnFailure = options.markUnavailableOnFailure !== false;
    if (markUnavailableOnFailure
      && this.connectionMeasurement?.sessionRevision === sessionRevision
      && this.connectionMeasurement.state === "offline") {
      this.recordConnectionMeasurement({
        requestSequence,
        sessionRevision,
        state: "reconnecting",
        requestLatencyMs: null,
        measuredAt: new Date(this.connectionClock.wallNow()).toISOString(),
      });
    }
    const url = new URL(`${session.serverUrl}${path}`);
    for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
    const signals = [sessionController.signal];
    if (init.signal) signals.push(init.signal);
    else signals.push(AbortSignal.timeout(15000));
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          "X-Emby-Authorization": this.authorizationHeader(session.accessToken),
          "X-MediaBrowser-Token": session.accessToken,
          ...(init.headers || {}),
        },
        signal: AbortSignal.any(signals),
        redirect: "manual",
      });
    } catch {
      if (this.session !== session || this.sessionController !== sessionController) {
        throw new AppError("SESSION_CHANGED", "The Jellyfin session changed while this request was running.");
      }
      if (init.signal?.aborted) {
        const reasonName = typeof init.signal.reason === "object" && init.signal.reason !== null
          ? asString(asRecord(init.signal.reason).name)
          : "";
        if (reasonName === "TimeoutError") throw new AppError("REQUEST_TIMEOUT", "The Jellyfin request timed out.");
        throw new AppError("REQUEST_CANCELLED", "The obsolete Jellyfin request was cancelled.");
      }
      if (!markUnavailableOnFailure) {
        throw new AppError("BROWSE_REQUEST_FAILED", "That library page could not be loaded. Try again.");
      }
      this.recordConnectionMeasurement({
        requestSequence,
        sessionRevision,
        state: "offline",
        requestLatencyMs: null,
        measuredAt: new Date(this.connectionClock.wallNow()).toISOString(),
      });
      throw new AppError("SERVER_UNAVAILABLE", "The Jellyfin server is unavailable.");
    }
    if (this.session !== session || this.sessionController !== sessionController) {
      void response.body?.cancel().catch(() => undefined);
      throw new AppError("SESSION_CHANGED", "The Jellyfin session changed while this request was running.");
    }
    const elapsed = this.connectionClock.monotonicNow() - startedAt;
    this.recordConnectionMeasurement({
      requestSequence,
      sessionRevision,
      state: "connected",
      requestLatencyMs: Number.isFinite(elapsed) ? Math.max(0, Math.min(120000, Math.round(elapsed))) : null,
      measuredAt: new Date(this.connectionClock.wallNow()).toISOString(),
    });
    if (!response.ok) {
      if (response.status === 401) throw new AppError("SESSION_EXPIRED", "Your Jellyfin session has expired.", 401);
      throw new AppError("JELLYFIN_REQUEST_FAILED", `Jellyfin request failed (${response.status}).`, response.status);
    }
    return response;
  }

  private authorizationHeader(token?: string): string {
    const fields = [
      `Client="${this.identity.clientName.replaceAll('"', '')}"`,
      `Device="${this.identity.deviceName.replaceAll('"', '')}"`,
      `DeviceId="${this.identity.deviceId}"`,
      `Version="${this.identity.clientVersion}"`,
    ];
    if (token) fields.push(`Token="${token}"`);
    return `MediaBrowser ${fields.join(", ")}`;
  }

  private requireSession(): AuthenticatedState {
    if (!this.session) throw new AppError("NOT_AUTHENTICATED", "Sign in to Jellyfin first.", 401);
    return this.session;
  }

  private setSession(session: AuthenticatedState | null): void {
    this.sessionController.abort();
    this.sessionController = new AbortController();
    this.session = session;
    this.liveTvSearchCache = null;
    this.liveTvSearchCachePromise = null;
    this.peopleFilterCache.clear();
    this.sessionRevision += 1;
    this.connectionMeasurement = null;
    this.emitConnectionDiagnostics();
  }

  private recordConnectionMeasurement(measurement: ConnectionMeasurement): void {
    if (measurement.sessionRevision !== this.sessionRevision) return;
    if (this.connectionMeasurement && measurement.requestSequence < this.connectionMeasurement.requestSequence) return;
    this.connectionMeasurement = measurement;
    this.emitConnectionDiagnostics();
  }

  private emitConnectionDiagnostics(): void {
    const diagnostics = this.getConnectionDiagnostics();
    for (const listener of this.connectionListeners) {
      try { listener(diagnostics); } catch { /* Connection observers cannot affect authenticated requests. */ }
    }
  }

  private async runSessionMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionMutationTail;
    let release!: () => void;
    this.sessionMutationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private safeSession(): SafeSession {
    if (!this.session) return { authenticated: false, persistence: "none", server: null, user: null };
    return {
      authenticated: true,
      persistence: this.sessionStore.getPersistence(),
      server: {
        address: this.session.serverUrl,
        id: this.session.serverId,
        name: this.session.serverName,
        version: this.session.serverVersion,
      },
      user: { id: this.session.userId, name: this.session.userName },
    };
  }

  private items(value: JsonRecord): unknown[] {
    return Array.isArray(value.Items) ? value.Items : [];
  }
}
