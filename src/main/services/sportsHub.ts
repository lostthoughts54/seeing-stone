import { randomUUID } from "node:crypto";
import type { LiveTvChannel } from "../../shared/contracts";
import {
  SPORTS_SCHEDULE_MAX_BYTES, sportsScheduleSchema, type SportsCandidateInput, type SportsChannelMatch,
  type SportsChannelResults, type SportsEvent, type SportsRecordingInput, type SportsRecordingPlan,
} from "../../shared/sports";
import { iptvRecordingScheduleSchema } from "../../shared/iptv";
import { AppError } from "./errors";
import type { IptvRecordingScheduleService } from "./iptvRecordingSchedule";
import type { IptvService } from "./iptvService";
import type { JellyfinApi } from "./jellyfinApi";
import type { PlaybackCommandService } from "./playbackCommandService";
import { compareSportsChannels, matchSportsChannel, sportsChannelQueries, sportsChannelRegion, sportsGuideWindow, sportsRecordingProgramme, type SportsGuideProgramme } from "./sportsMatcher";

type JellyfinSource = Pick<JellyfinApi, "getAuthenticatedSocketContext" | "getLiveTvChannels" | "getLiveTvChannelPrograms" | "getLiveTvProgramSearch" | "createLiveTvRecording">;
type IptvSource = Pick<IptvService, "list" | "searchLiveCandidates" | "schedule" | "searchLoadedGuide">;
type Playback = Pick<PlaybackCommandService, "startLive" | "startIptv">;
type Target = { source: "jellyfin"; sessionRevision: number } | { source: "iptv"; providerId: string };
type RecordingResult = "scheduled" | "already-scheduled";
type RecordingDraft = { plan: SportsRecordingPlan; programId?: string; saving?: Promise<RecordingResult> };
type Candidate = { match: SportsChannelMatch; target: Target; draft?: RecordingDraft };

const maxResults = 600;

export class SportsHubService {
  private events = new Map<string, SportsEvent>();
  private automaticEvents = new Map<string, SportsEvent>();
  private readonly selections = new Map<string, Map<string, Candidate>>();
  private readonly searches = new Map<SportsEvent, Promise<SportsChannelResults>>();
  private readonly checks = new Map<Candidate, Promise<SportsChannelMatch>>();
  private jellyfinChannels?: { revision: number; expires: number; result: Promise<LiveTvChannel[]> };

  constructor(
    private readonly jellyfin: JellyfinSource,
    private readonly iptv: IptvSource,
    private readonly playback: Playback,
    private readonly recordings?: Pick<IptvRecordingScheduleService, "create">,
  ) {}

  importSchedule(text: string): SportsEvent[] {
    const invalid = () => new AppError("INVALID_SPORTS_SCHEDULE", "Use the Sports Hub JSON format with unique event IDs and kickoff times with a UTC offset.", 422);
    if (Buffer.byteLength(text, "utf8") > SPORTS_SCHEDULE_MAX_BYTES) throw invalid();
    let value: unknown;
    try { value = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw invalid(); }
    const parsed = sportsScheduleSchema.safeParse(value);
    if (!parsed.success || parsed.data.events.some(event => /^(?:bbs|epgtalk):/.test(event.id))) throw invalid();
    const events = parsed.data.events.map(event => ({ ...event, startUtc: new Date(event.startUtc).toISOString() }))
      .sort((left, right) => left.startUtc.localeCompare(right.startUtc) || left.id.localeCompare(right.id));
    for (const id of this.events.keys()) this.selections.delete(id);
    this.events = new Map(events.map(event => [event.id, event]));
    return events;
  }

  setAutomaticEvents(events: SportsEvent[]): void {
    const previous = this.automaticEvents;
    const next = new Map<string, SportsEvent>();
    for (const event of events) {
      const old = previous.get(event.id);
      if (old && JSON.stringify(old) === JSON.stringify(event)) next.set(event.id, old);
      else {
        this.selections.delete(event.id);
        next.set(event.id, event);
      }
    }
    for (const id of previous.keys()) if (!next.has(id)) this.selections.delete(id);
    this.automaticEvents = next;
  }

  find(eventId: string): Promise<SportsChannelResults> {
    const event = this.requireEvent(eventId);
    const running = this.searches.get(event);
    if (running) return running;
    if (this.searches.size >= 2) throw new AppError("SPORTS_SEARCH_BUSY", "Sports channel searches are busy. Try again in a moment.", 429);
    const search = this.findChannels(event).finally(() => this.searches.delete(event));
    this.searches.set(event, search);
    return search;
  }

  private async findChannels(event: SportsEvent): Promise<SportsChannelResults> {
    const queries = sportsChannelQueries(event);
    const session = this.session();
    const results = await Promise.allSettled([
      session && queries.length ? this.loadJellyfinChannels(session.sessionRevision) : Promise.resolve([]),
      this.findIptvChannels(event, queries),
    ] as const);
    const [jellyfin, iptv] = results;
    let limited = jellyfin.status === "rejected" || iptv.status === "rejected";
    let jellyfinCandidates: Candidate[] = [];
    if (session && jellyfin.status === "fulfilled") {
      for (const channel of jellyfin.value) {
        const candidate = this.makeCandidate(event, { source: "jellyfin", sessionRevision: session.sessionRevision },
          session.serverName, channel.id, channel.name, channel.isFavorite);
        if (candidate) jellyfinCandidates.push(candidate);
      }
    }
    if (session && !jellyfinCandidates.length && this.session()?.sessionRevision === session.sessionRevision) {
      try { jellyfinCandidates = await this.findJellyfinGuide(event, session); }
      catch { limited = true; }
    }
    if (session && this.session()?.sessionRevision !== session.sessionRevision) {
      jellyfinCandidates = [];
      limited = true;
    }
    if (this.requireEvent(event.id) !== event) throw this.staleSelection();
    const candidates = jellyfinCandidates;
    if (iptv.status === "fulfilled") {
      limited ||= iptv.value.limited;
      candidates.push(...iptv.value.channels);
    }
    candidates.sort((left, right) => compareSportsChannels(left.match, right.match));
    const visible = candidates.slice(0, maxResults);
    this.selections.delete(event.id);
    if (this.selections.size >= 4) this.selections.delete(this.selections.keys().next().value!);
    this.selections.set(event.id, new Map(visible.map(candidate => [candidate.match.candidateId, candidate])));
    return { channels: visible.map(candidate => candidate.match), limited: limited || candidates.length > visible.length };
  }

  private async findJellyfinGuide(event: SportsEvent, session: NonNullable<ReturnType<SportsHubService["session"]>>): Promise<Candidate[]> {
    const candidates = new Map<string, Candidate>();
    for (const query of guideQueries(event)) {
      const { programs } = await this.jellyfin.getLiveTvProgramSearch(query);
      // Check all matching rows for each channel before ranking overlapping guide data.
      const byChannel = new Map<string, { channel: LiveTvChannel; programmes: SportsGuideProgramme[] }>();
      for (const { channel, program } of programs) {
        const entry = byChannel.get(channel.id) ?? { channel, programmes: [] };
        entry.programmes.push({ ...program, title: program.name, subtitle: program.episodeTitle, description: program.overview });
        byChannel.set(channel.id, entry);
      }
      for (const { channel, programmes } of byChannel.values()) {
        if (candidates.has(channel.id)) continue;
        const candidate = this.makeCandidate(event, { source: "jellyfin", sessionRevision: session.sessionRevision },
          session.serverName, channel.id, channel.name, channel.isFavorite, programmes);
        if (candidate?.match.confidence === "epg-confirmed") candidates.set(channel.id, candidate);
      }
    }
    return [...candidates.values()];
  }

  private async findIptvChannels(event: SportsEvent, queries: string[]): Promise<{ channels: Candidate[]; limited: boolean }> {
    const providers = await this.iptv.list();
    const channels: Candidate[] = [];
    let limited = false;
    for (const { provider, counts } of providers) {
      if (provider.kind !== "xtream" || !counts.live) continue;
      const seen = new Set<string>();
      const providerChannels: Candidate[] = [];
      try {
        const catalogue = await this.iptv.searchLiveCandidates(provider.providerId, queries);
        limited ||= catalogue.limited;
        for (const channel of catalogue.items) {
          const candidate = this.makeCandidate(event, { source: "iptv", providerId: provider.providerId },
            provider.name, channel.identity.itemId, channel.name, channel.favourite);
          if (candidate) providerChannels.push(candidate);
        }
        if (!providerChannels.length) {
          const window = sportsGuideWindow(event);
          for (const query of guideQueries(event)) {
            const matches = await this.iptv.searchLoadedGuide(provider.providerId, query, window);
            for (const channel of matches) {
              const { itemId } = channel.identity;
              if (seen.has(itemId)) continue;
              seen.add(itemId);
              const guide = await this.iptv.schedule(provider.providerId, itemId).catch(() => null);
              if (!guide || guide.stale) continue;
              const candidate = this.makeCandidate(event, { source: "iptv", providerId: provider.providerId },
                provider.name, itemId, channel.name, channel.favourite, guide.programmes);
              if (candidate?.match.confidence === "epg-confirmed") providerChannels.push(candidate);
            }
          }
        }
        channels.push(...providerChannels);
      } catch { limited = true; }
    }
    return { channels, limited };
  }

  private makeCandidate(event: SportsEvent, target: Target, sourceName: string, channelId: string, channelName: string, favourite: boolean,
    programmes: readonly SportsGuideProgramme[] = []): Candidate | null {
    const evidence = matchSportsChannel(event, channelName, programmes);
    if (!evidence) return null;
    return { target, match: { candidateId: randomUUID(), channelId, channelName, source: target.source, sourceName, favourite,
      region: sportsChannelRegion(channelName), guide: programmes.length ? "available" : "unchecked", ...evidence } };
  }

  verify(input: SportsCandidateInput): Promise<SportsChannelMatch> {
    const candidate = this.requireCandidate(input);
    const running = this.checks.get(candidate);
    if (running) return running;
    if (this.checks.size >= 4) throw new AppError("SPORTS_GUIDE_BUSY", "Guide checks are busy. Try again in a moment.", 429);
    const check = this.checkGuide(this.requireEvent(input.eventId), candidate).then(match => {
      if (this.requireCandidate(input) !== candidate) throw this.staleSelection();
      return match;
    }).finally(() => this.checks.delete(candidate));
    this.checks.set(candidate, check);
    return check;
  }

  private async checkGuide(event: SportsEvent, { target, match }: Candidate): Promise<SportsChannelMatch> {
    const { startUtc, endUtc } = sportsGuideWindow(event);
    const fallbackEvidence = matchSportsChannel(event, match.channelName) ?? {
      confidence: "possible" as const, reason: "guide-matchup-unverified" as const,
    };
    const fallback = { ...match, ...fallbackEvidence };
    let programmes: SportsGuideProgramme[];
    try {
      if (target.source === "jellyfin") {
        programmes = await this.jellyfinGuide(event, match.channelId);
      } else {
        const result = await this.iptv.schedule(target.providerId, match.channelId);
        if (result.stale) return { ...fallback, guide: "stale" };
        programmes = result.programmes;
      }
    } catch { return { ...fallback, guide: "unavailable" }; }
    const inWindow = programmes.filter(programme => Date.parse(programme.endUtc) > Date.parse(startUtc)
      && Date.parse(programme.startUtc) < Date.parse(endUtc));
    if (!inWindow.length) return { ...fallback, guide: "unavailable" };
    const evidence = matchSportsChannel(event, match.channelName, inWindow);
    return evidence ? { ...match, ...evidence, guide: "available" }
      : { ...match, confidence: "possible", reason: "guide-matchup-unverified", guide: "available" };
  }

  tune(input: SportsCandidateInput) {
    const { target, match } = this.requireCandidate(input);
    if (target.source === "jellyfin") return this.playback.startLive(match.channelId, "local-user");
    return this.playback.startIptv({ providerId: target.providerId, contentType: "live", itemId: match.channelId });
  }

  private async jellyfinGuide(event: SportsEvent, channelId: string) {
    const { startUtc, endUtc } = sportsGuideWindow(event);
    const programmes = await this.jellyfin.getLiveTvChannelPrograms(channelId, startUtc, endUtc);
    return programmes.map(programme => ({ ...programme, title: programme.name, subtitle: programme.episodeTitle, description: programme.overview }));
  }

  async planRecording(input: SportsCandidateInput): Promise<SportsRecordingPlan> {
    const candidate = this.requireCandidate(input);
    const event = this.requireEvent(input.eventId);
    const { match, target } = candidate;
    let draft: RecordingDraft;
    if (target.source === "jellyfin") {
      const programmes = await this.jellyfinGuide(event, match.channelId);
      const listing = sportsRecordingProgramme(event, match.channelName, programmes);
      if (!listing) throw new AppError("SPORTS_RECORDING_NO_PROGRAMME", "Jellyfin has no matching guide programme on this channel. Try another channel or check the Jellyfin TV guide.", 422);
      const { programme, guide } = listing;
      draft = { programId: programme.id, plan: {
        draftId: randomUUID(), source: target.source, programmeTitle: programme.title, guide,
        startUtc: programme.startUtc, endUtc: programme.endUtc, alreadyScheduled: Boolean(programme.timerId),
      } };
    } else {
      const schedule = await this.iptv.schedule(target.providerId, match.channelId).catch(() => null);
      const listing = schedule && !schedule.stale ? sportsRecordingProgramme(event, match.channelName, schedule.programmes) : null;
      const kickoff = Date.parse(event.startUtc);
      const start = listing ? Date.parse(listing.programme.startUtc) : kickoff - 10 * 60_000;
      const end = listing ? Date.parse(listing.programme.endUtc) : kickoff + 4 * 60 * 60_000;
      draft = { plan: {
        draftId: randomUUID(), source: target.source, programmeTitle: listing?.programme.title ?? null, guide: listing?.guide ?? "estimate",
        startUtc: new Date(Math.max(Date.now(), start)).toISOString(), endUtc: new Date(end).toISOString(), alreadyScheduled: false,
      } };
    }
    if (this.requireCandidate(input) !== candidate) throw this.staleSelection();
    if (Date.parse(draft.plan.endUtc) <= Date.now()) throw this.recordingEnded();
    candidate.draft = draft;
    return draft.plan;
  }

  scheduleRecording(input: SportsRecordingInput): Promise<RecordingResult> {
    const candidate = this.requireCandidate(input);
    const draft = candidate.draft;
    if (!draft || draft.plan.draftId !== input.draftId) throw this.staleSelection();
    if (draft.saving) return draft.saving;
    const event = this.requireEvent(input.eventId);
    draft.saving = this.saveRecording(input, event, candidate, draft).catch(error => { draft.saving = undefined; throw error; });
    return draft.saving;
  }

  private async saveRecording(input: SportsRecordingInput, event: SportsEvent, candidate: Candidate, draft: RecordingDraft): Promise<RecordingResult> {
    const { target, match } = candidate;
    if (target.source === "iptv") {
      if (!this.recordings) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "Scheduled IPTV recordings are unavailable.", 503);
      if (!input.times) throw new AppError("SPORTS_RECORDING_TIME", "Choose a start and end time for the recording.", 422);
      await this.recordings.create(iptvRecordingScheduleSchema.parse({
        providerId: target.providerId, channelId: match.channelId, title: `${event.away} vs. ${event.home}`, ...input.times,
      }));
      return "scheduled";
    }
    if (input.times) throw new AppError("SPORTS_RECORDING_TIME", "Jellyfin uses the programme's guide times.", 422);
    const programmes = await this.jellyfinGuide(event, match.channelId);
    if (this.requireCandidate(input) !== candidate || candidate.draft !== draft) throw this.staleSelection();
    const listing = sportsRecordingProgramme(event, match.channelName, programmes);
    if (!listing || listing.programme.id !== draft.programId || listing.programme.startUtc !== draft.plan.startUtc
      || listing.programme.endUtc !== draft.plan.endUtc || listing.programme.title !== draft.plan.programmeTitle || listing.guide !== draft.plan.guide) {
      throw new AppError("SPORTS_RECORDING_GUIDE_CHANGED", "The Jellyfin guide changed. Open Schedule recording again to review the programme.", 409);
    }
    if (Date.parse(listing.programme.endUtc) <= Date.now()) throw this.recordingEnded();
    if (listing.programme.timerId) return "already-scheduled";
    await this.jellyfin.createLiveTvRecording(listing.programme.id, false);
    return "scheduled";
  }

  private recordingEnded(): AppError {
    return new AppError("SPORTS_RECORDING_ENDED", "The recording window for this game has ended.", 422);
  }

  private session(): ReturnType<JellyfinSource["getAuthenticatedSocketContext"]> | null {
    try { return this.jellyfin.getAuthenticatedSocketContext(); } catch { return null; }
  }

  private loadJellyfinChannels(revision: number): Promise<LiveTvChannel[]> {
    if (this.jellyfinChannels?.revision === revision && this.jellyfinChannels.expires > Date.now()) return this.jellyfinChannels.result;
    const entry = { revision, expires: Number.POSITIVE_INFINITY, result: this.jellyfin.getLiveTvChannels() };
    this.jellyfinChannels = entry;
    void entry.result.then(() => { entry.expires = Date.now() + 60_000; }, () => {
      if (this.jellyfinChannels === entry) this.jellyfinChannels = undefined;
    });
    return entry.result;
  }

  private requireEvent(eventId: string): SportsEvent {
    const event = this.events.get(eventId) ?? this.automaticEvents.get(eventId);
    if (!event) throw this.staleSelection();
    return event;
  }

  private requireCandidate({ eventId, candidateId }: SportsCandidateInput): Candidate {
    const candidate = this.selections.get(eventId)?.get(candidateId);
    if (!candidate || (candidate.target.source === "jellyfin" && this.session()?.sessionRevision !== candidate.target.sessionRevision)) {
      throw this.staleSelection();
    }
    return candidate;
  }

  private staleSelection(): AppError {
    return new AppError("SPORTS_SELECTION_CHANGED", "This Sports Hub selection changed. Select the game again.", 409);
  }
}

function guideQueries(event: SportsEvent): string[] {
  const query = `${event.away} ${event.home}`;
  const awayAlias = event.awayAliases?.find(alias => alias.length > 4) ?? event.away;
  const homeAlias = event.homeAliases?.find(alias => alias.length > 4) ?? event.home;
  return [...new Set([query, `${awayAlias} ${homeAlias}`])];
}
