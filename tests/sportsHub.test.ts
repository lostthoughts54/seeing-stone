import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveTvChannel, LiveTvProgram, PlaybackStartResult } from "../src/shared/contracts";
import type { IptvAccountTestStatus, IptvCatalogueItem, IptvRecordingScheduleInput } from "../src/shared/iptv";
import type { SportsEvent } from "../src/shared/sports";
import { SportsHubService } from "../src/main/services/sportsHub";
import { matchSportsChannel, sportsChannelRegion } from "../src/main/services/sportsMatcher";

const event: SportsEvent = {
  id: "alabama-georgia", league: "ncaaf", away: "Alabama", home: "Georgia",
  startUtc: "2027-10-02T15:30:00-04:00", broadcasts: [{ network: "FOX", coverage: "national" }],
};
const startUtc = "2027-10-02T19:30:00.000Z";
const endUtc = "2027-10-02T22:30:00.000Z";
const programme = (title: string, extras?: { subtitle?: string; description?: string }) => ({ title, startUtc, endUtc, ...extras });
const generic = programme("College Football");
const abcEvent: SportsEvent = { ...event, broadcasts: [{ network: "ABC", coverage: "unknown" }] };

describe("Sports Hub football guide evidence", () => {
  it("keeps generic football likely for a national network and possible for an unknown market", () => {
    expect(matchSportsChannel(event, "US| FOX Dothan FHD", [generic])).toEqual({ confidence: "likely", reason: "guide-generic-football" });
    expect(matchSportsChannel(event, "WDFX-TV HD")).toEqual({ confidence: "likely", reason: "national-network" });
    expect(matchSportsChannel({ ...event, broadcasts: [{ network: "FOX", coverage: "regional" }] }, "WAGA-TV", [generic]))
      .toEqual({ confidence: "possible", reason: "uncertain-market" });
  });

  it("confirms named games and recognizes distinct opponents, replays and conflicting rows", () => {
    expect(matchSportsChannel(event, "FOX Atlanta", [programme("College Football", { subtitle: "Alabama @ Georgia" })]))
      .toEqual({ confidence: "epg-confirmed", reason: "guide-names-matchup" });
    expect(matchSportsChannel(event, "WAGA-TV", [programme("College Football", { description: "Georgia vs. Alabama" })]))
      .toEqual({ confidence: "epg-confirmed", reason: "guide-names-matchup" });
    expect(matchSportsChannel({ ...event, homeAliases: ["Georgia Bulldogs"], awayAliases: ["Alabama Crimson Tide"] },
      "WAGA-TV", [programme("Alabama Crimson Tide vs. Georgia Bulldogs")])?.confidence).toBe("epg-confirmed");
    expect(matchSportsChannel(event, "WAGA-TV", [programme("Alabama at Georgia State")])?.confidence).toBe("conflicting");
    expect(matchSportsChannel(event, "WAGA-TV", [programme("Alabama at Georgia Replay")])?.confidence).toBe("conflicting");
    expect(matchSportsChannel(event, "WAGA-TV", [programme("Alabama at Georgia"), programme("Auburn at LSU")])?.confidence).toBe("possible");
    expect(matchSportsChannel(event, "WAGA-TV", [{ ...programme("Alabama at Georgia"), startUtc: "2027-10-02T21:00:00Z" }])?.confidence).toBe("likely");
  });

  it("excludes neighboring brands, unrelated subchannels, foreign feeds and headings", () => {
    for (const channel of ["FOX News", "FOX Business", "FS1", "FS2", "FOX Deportes", "CA | FOX", "WAGA 5.2", "##### FOX #####"]) {
      expect(matchSportsChannel(event, channel, [generic]), channel).toBeNull();
    }
    expect(matchSportsChannel(event, "FOX East", [generic])?.confidence).toBe("possible");
    expect(matchSportsChannel({ ...event, broadcasts: [{ network: "ESPN+", coverage: "national" }] }, "ESPN", [generic])).toBeNull();
  });

  it("recognizes provider labels and call signs for Texas ABC affiliates", () => {
    const stations = [
      "US| ABC 13 HOUSTON TX (KTRK)", "US| ABC 28 (KAMC) LUBBOCK TX", "US| ABC 12 SAN ANTONIO TX (KSAT)",
      "PRIME| ABC13 HOUSTON ᴿᴬᵂ", "TV| DALLAS, TX WFAA ABC 8 A3 HD MIAMI ᶜᶦᵗʸ ᴿᴬᵂ", "KVUE-DT 24.1",
    ];
    for (const station of stations) {
      expect(matchSportsChannel(abcEvent, station, [generic]), station).toEqual({ confidence: "possible", reason: "uncertain-market" });
      expect(sportsChannelRegion(station), station).toBe("Texas");
    }
    expect(matchSportsChannel(abcEvent, stations[0], [programme("Alabama at Georgia")])?.confidence).toBe("epg-confirmed");
  });

  it("recognizes labeled ABC affiliates outside its station list without elevating them to likely", () => {
    const national = { ...abcEvent, broadcasts: [{ network: "ABC", coverage: "national" as const }] };
    for (const station of ["US| ABC 10 ALBANY NY (WTEN)", "PRIME| ABC CINCINNATI (WCPO) ᴿᴬᵂ", "TV| ATLANTA, GA WSB ABC 2 A3 HD ATLANTA ᴿᴬᵂ"]) {
      expect(matchSportsChannel(national, station, [generic]), station).toEqual({ confidence: "possible", reason: "alternate-feed" });
    }
    for (const station of ["TV| ABC LOCALISH", "PRIME| ABC WACO NEWS (KXXV)", "LAT| ABC 8 DALLAS TX (WFAA)", "AU| ABC", "US| ABC 8.2 DALLAS TX (WFAA)", "US| ABC DALLAS (WFAA-D2)", "##### ABC TEXAS #####"]) {
      expect(matchSportsChannel(abcEvent, station, [generic]), station).toBeNull();
    }
  });
});

const providerId = "135fc841-d162-4582-8ee7-9b5eefd8fb2e";
const provider: IptvAccountTestStatus = {
  provider: { providerId, kind: "xtream", name: "Test TV" }, phase: "ready", message: "", imported: 1,
  lastSuccessfulAt: startUtc, counts: { live: 1, movie: 0, series: 0 },
};
const channel: IptvCatalogueItem = {
  identity: { providerId, itemId: "station", contentType: "live" }, name: "US | FOX Dothan FHD", groupId: null, groupName: null,
  channelNumber: null, favourite: false, hidden: false,
};
const jellyfinChannel: LiveTvChannel = {
  id: "station", name: "FOX Atlanta", number: "5", imageTag: null, isFavorite: false, currentProgramId: null, categories: [],
};
const jellyfinListing: LiveTvProgram = {
  id: "game-programme", channelId: jellyfinChannel.id, name: "College Football", overview: "", genres: [], startUtc, endUtc,
  episodeTitle: null, seasonNumber: null, episodeNumber: null, isLive: true, isSeries: false, isMovie: false, isNews: false,
  isKids: false, isSports: true, timerId: null, seriesTimerId: null,
};

function setup() {
  let sessionRevision: number | undefined;
  const jellyfin = {
    getAuthenticatedSocketContext: () => {
      if (sessionRevision === undefined) throw new Error("Signed out");
      return { serverId: "server", serverAddress: "http://local", serverName: "Test Jellyfin", userId: "user", userName: "User",
        serverVersion: "10.11.0", authorizationHeader: "secret", deviceId: "device", sessionRevision, signal: new AbortController().signal };
    },
    getLiveTvChannels: vi.fn(async () => [jellyfinChannel]),
    getLiveTvChannelPrograms: vi.fn(async (): Promise<LiveTvProgram[]> => []),
    createLiveTvRecording: vi.fn(async (_programId: string, _series: boolean) => undefined),
    getLiveTvProgramSearch: vi.fn(async (): Promise<import("../src/shared/contracts").LiveTvProgramSearch> => ({
      channels: [], programs: [], horizonStartUtc: startUtc, horizonEndUtc: endUtc, truncated: false,
    })),
  };
  const iptv = {
    list: vi.fn(async () => [provider]),
    searchLiveCandidates: vi.fn(async () => ({ items: [channel], limited: false })),
    schedule: vi.fn(async () => ({ programmes: [{ id: "guide", ...generic, description: "Generic listing" }], fetchedAt: startUtc, stale: false })),
    searchLoadedGuide: vi.fn(async (): Promise<IptvCatalogueItem[]> => []),
  };
  const playback = {
    startLive: vi.fn().mockResolvedValue({ playbackId: "jellyfin-play" } as PlaybackStartResult),
    startIptv: vi.fn().mockResolvedValue({ playbackId: "iptv-play" } as PlaybackStartResult),
  };
  const recordings = { create: vi.fn(async (_input: IptvRecordingScheduleInput) => undefined) };
  const hub = new SportsHubService(jellyfin, iptv, playback, recordings);
  return { hub, jellyfin, iptv, playback, recordings, setSession: (value: number | undefined) => { sessionRevision = value; } };
}

describe("Sports Hub schedule-to-tune flow", () => {
  it("keeps affiliates beyond the first catalogue page available to check and tune", async () => {
    const { hub, iptv, playback } = setup();
    const local = { ...channel, identity: { ...channel.identity, itemId: "texas" }, name: "WFAA" };
    const items = Array.from({ length: 240 }, (_, index) => ({
      ...channel, name: "US| ABC 10 ALBANY NY (WTEN)", identity: { ...channel.identity, itemId: String(index) },
    }));
    iptv.searchLiveCandidates.mockResolvedValue({ items: [...items, local], limited: false });
    hub.importSchedule(JSON.stringify({ events: [abcEvent] }));
    const result = await hub.find(abcEvent.id);
    expect(iptv.searchLiveCandidates).toHaveBeenCalledExactlyOnceWith(providerId, expect.arrayContaining(["abc", "wfaa"]));
    expect(result.channels).toHaveLength(241);
    expect(result.limited).toBe(false);
    const match = result.channels.find(item => item.channelId === local.identity.itemId)!;
    expect(match).toMatchObject({ region: "Texas", confidence: "possible" });
    await hub.tune({ eventId: abcEvent.id, candidateId: match.candidateId });
    expect(playback.startIptv).toHaveBeenCalledWith(local.identity);
  });

  it("finds and tunes the IPTV network when the signed-out guide never names the teams", async () => {
    const { hub, jellyfin, iptv, playback } = setup();
    expect(hub.importSchedule(JSON.stringify({ events: [event] }))).toEqual([{ ...event, startUtc }]);
    const { channels } = await hub.find(event.id);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ channelId: "station", confidence: "likely", guide: "unchecked" });
    const input = { eventId: event.id, candidateId: channels[0].candidateId };
    expect(await hub.verify(input)).toMatchObject({ confidence: "likely", guide: "available", reason: "guide-generic-football" });
    expect(iptv.schedule).toHaveBeenCalledWith(providerId, "station");
    expect(await hub.tune(input)).toMatchObject({ playbackId: "iptv-play" });
    expect(playback.startIptv).toHaveBeenCalledWith(channel.identity);
    expect(jellyfin.getLiveTvChannels).not.toHaveBeenCalled();
  });

  it("keeps same-ID stations distinct and rejects a match from an earlier Jellyfin profile", async () => {
    const { hub, jellyfin, playback, setSession } = setup();
    setSession(1);
    hub.importSchedule(JSON.stringify({ events: [event] }));
    const { channels } = await hub.find(event.id);
    expect(channels.map(match => match.source)).toEqual(["jellyfin", "iptv"]);
    const input = { eventId: event.id, candidateId: channels[0].candidateId };
    await hub.verify(input);
    expect(jellyfin.getLiveTvChannelPrograms).toHaveBeenCalledWith("station", "2027-10-02T19:00:00.000Z", "2027-10-02T23:30:00.000Z");
    await hub.tune(input);
    expect(playback.startLive).toHaveBeenCalledWith("station", "local-user");
    setSession(2);
    expect(() => hub.tune(input)).toThrow("selection changed");
  });

  it("preserves a valid import on a bad replacement and expires candidates on a successful replacement", async () => {
    const { hub, iptv } = setup();
    hub.importSchedule(JSON.stringify({ events: [event] }));
    expect(() => hub.importSchedule(JSON.stringify({ events: [event, event] }))).toThrow("unique event IDs");
    const { channels } = await hub.find(event.id);
    const input = { eventId: event.id, candidateId: channels[0].candidateId };
    iptv.schedule.mockResolvedValue({ programmes: [{ id: "stale", ...programme("Alabama at Georgia"), description: "" }], fetchedAt: startUtc, stale: true });
    expect(await hub.verify(input)).toMatchObject({ confidence: "likely", guide: "stale" });
    hub.importSchedule(JSON.stringify({ events: [{ ...event, startUtc: endUtc }] }));
    expect(() => hub.tune(input)).toThrow("selection changed");
  });

  it("uses exact guide evidence for a dedicated channel when the feed has no network", async () => {
    const { hub, iptv } = setup();
    const upcoming = { ...event, id: "bbs:demo", broadcasts: [] };
    hub.setAutomaticEvents([upcoming]);
    iptv.searchLoadedGuide.mockResolvedValue([{ ...channel, name: "College Event 07" }]);
    iptv.schedule.mockResolvedValue({ programmes: [{ id: "guide", ...programme("Alabama at Georgia"), description: "" }], fetchedAt: startUtc, stale: false });
    const { channels } = await hub.find(upcoming.id);
    expect(channels).toMatchObject([{ channelName: "College Event 07", confidence: "epg-confirmed", guide: "available" }]);
    hub.setAutomaticEvents([{ ...upcoming, startUtc: endUtc }]);
    expect(() => hub.tune({ eventId: upcoming.id, candidateId: channels[0].candidateId })).toThrow("selection changed");
  });
});

describe("Sports Hub recording scheduling", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2027-10-02T12:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); });

  async function find(hub: SportsHubService, source: "iptv" | "jellyfin") {
    hub.importSchedule(JSON.stringify({ events: [event] }));
    const { channels } = await hub.find(event.id);
    return { eventId: event.id, candidateId: channels.find(channel => channel.source === source)!.candidateId };
  }

  it("prefills a guide-confirmed IPTV broadcast and saves the edited times without tuning", async () => {
    const { hub, iptv, recordings, playback } = setup();
    iptv.schedule.mockResolvedValue({ programmes: [{ id: "sports-listing", ...programme("Alabama at Georgia"), description: "" }], fetchedAt: startUtc, stale: false });
    const input = await find(hub, "iptv");
    const plan = await hub.planRecording(input);
    expect(plan).toMatchObject({ source: "iptv", guide: "matchup", startUtc, endUtc });
    expect(plan).not.toHaveProperty("providerId");
    const times = { startUtc, endUtc: "2027-10-02T23:00:00.000Z" };
    await expect(hub.scheduleRecording({ ...input, draftId: plan.draftId, times })).resolves.toBe("scheduled");
    expect(recordings.create).toHaveBeenCalledExactlyOnceWith({ ...times, providerId, channelId: "station", title: "Alabama vs. Georgia" });
    expect(playback.startIptv).not.toHaveBeenCalled();
  });

  it("uses an editable kickoff estimate for stale IPTV guide data and rejects a replaced selection", async () => {
    const { hub, iptv, recordings } = setup();
    iptv.schedule.mockResolvedValue({ programmes: [], fetchedAt: startUtc, stale: true });
    const input = await find(hub, "iptv");
    const plan = await hub.planRecording(input);
    expect(plan).toMatchObject({ guide: "estimate", startUtc: "2027-10-02T19:20:00.000Z", endUtc: "2027-10-02T23:30:00.000Z" });
    hub.importSchedule(JSON.stringify({ events: [{ ...event, startUtc: endUtc }] }));
    expect(() => hub.scheduleRecording({ ...input, draftId: plan.draftId, times: { startUtc, endUtc } })).toThrow("selection changed");
    expect(recordings.create).not.toHaveBeenCalled();
  });

  it("shows the generic Jellyfin listing and creates only one timer for a submitted draft", async () => {
    const { hub, jellyfin, setSession } = setup();
    setSession(1);
    jellyfin.getLiveTvChannelPrograms.mockResolvedValue([jellyfinListing]);
    const input = await find(hub, "jellyfin");
    const plan = await hub.planRecording(input);
    expect(plan).toMatchObject({ source: "jellyfin", guide: "generic", programmeTitle: "College Football", startUtc, endUtc, alreadyScheduled: false });
    const submit = { ...input, draftId: plan.draftId };
    expect(await Promise.all([hub.scheduleRecording(submit), hub.scheduleRecording(submit)])).toEqual(["scheduled", "scheduled"]);
    expect(jellyfin.createLiveTvRecording).toHaveBeenCalledExactlyOnceWith("game-programme", false);
  });

  it("refuses conflicting Jellyfin listings and changes between preview and confirmation", async () => {
    const { hub, jellyfin, setSession } = setup();
    setSession(1);
    const input = await find(hub, "jellyfin");
    const conflicting = { ...jellyfinListing, id: "another-game", name: "Auburn at LSU" };
    jellyfin.getLiveTvChannelPrograms.mockResolvedValue([conflicting]);
    await expect(hub.planRecording(input)).rejects.toMatchObject({ code: "SPORTS_RECORDING_NO_PROGRAMME" });
    jellyfin.getLiveTvChannelPrograms.mockResolvedValue([jellyfinListing]);
    const plan = await hub.planRecording(input);
    jellyfin.getLiveTvChannelPrograms.mockResolvedValue([conflicting]);
    await expect(hub.scheduleRecording({ ...input, draftId: plan.draftId })).rejects.toMatchObject({ code: "SPORTS_RECORDING_GUIDE_CHANGED" });
    expect(jellyfin.createLiveTvRecording).not.toHaveBeenCalled();
  });

  it("uses an existing Jellyfin timer and rejects a draft after switching profiles", async () => {
    const { hub, jellyfin, setSession } = setup();
    setSession(1);
    jellyfin.getLiveTvChannelPrograms.mockResolvedValue([{ ...jellyfinListing, timerId: "existing" }]);
    const input = await find(hub, "jellyfin");
    const plan = await hub.planRecording(input);
    expect(plan.alreadyScheduled).toBe(true);
    await expect(hub.scheduleRecording({ ...input, draftId: plan.draftId })).resolves.toBe("already-scheduled");
    setSession(2);
    expect(() => hub.scheduleRecording({ ...input, draftId: plan.draftId })).toThrow("selection changed");
    expect(jellyfin.createLiveTvRecording).not.toHaveBeenCalled();
  });
});
