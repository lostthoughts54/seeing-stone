import { mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sportsUpcomingDays, type SportsEvent } from "../src/shared/sports";
import { SportsScheduleService, SportsScheduleStore } from "../src/main/services/sportsSchedule";
import { BigBallsSportsScheduleProvider, SportsFeedRateLimit, type SportsScheduleProvider } from "../src/main/services/sportsScheduleProvider";

const key = "bbs_live_test_only_12345";
const league = "ncaaf" as const;
const timeZone = "America/New_York";
const day = "2026-10-17";
const kickoff = "2026-10-18T00:00:00Z";
const event: SportsEvent = { id: "bbs:game", league, startUtc: kickoff, home: "Georgia Bulldogs", away: "Alabama Crimson Tide",
  broadcasts: [{ network: "ESPN2", coverage: "national" }] };
const apiRow = { id: "game", league: "NCAAF", sport: "american_football", kickoff_utc: kickoff, status: "scheduled",
  home: { name: event.home, short_name: "UGA", logo_url: "https://example.test/logo" },
  away: { name: event.away, short_name: "ALA" }, broadcast: "ESPN2, FOX", score: { home: 44, away: 20 } };

describe("Big Balls Sports Data adapter", () => {
  it("asks for the local day and projects teams and TV assignments without spoilers or artwork", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ data: [apiRow] }));
    const result = await new BigBallsSportsScheduleProvider(request).fetchDay(key, league, day, timeZone);
    expect(result).toEqual({ partial: false, removedIds: [], events: [{
      ...event, startUtc: "2026-10-18T00:00:00.000Z", homeAliases: ["Georgia", "UGA"], awayAliases: ["Alabama", "ALA"],
      broadcasts: [{ network: "ESPN2", coverage: "national" }, { network: "FOX", coverage: "unknown" }],
    }] });
    const [url, options] = request.mock.calls[0];
    expect(new URL(String(url)).origin).toBe("https://api.bigballsdata.com");
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toMatchObject({ league, date: day, tz: timeZone, offset: "0" });
    expect(String(url)).not.toContain(key);
    expect(options).toMatchObject({ headers: { Authorization: `Bearer ${key}` }, redirect: "error" });
  });

  it("keeps the next UTC day in the local window and reports malformed or out-of-window rows", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ data: [apiRow, { ...apiRow, id: "cancelled", status: "cancelled" },
      { ...apiRow, id: "other-day", kickoff_utc: "2026-10-18T15:00:00Z" }, { ...apiRow, id: "tbd", time_precision: "date" }, { unknown: "schema" }] }));
    const result = await new BigBallsSportsScheduleProvider(request).fetchDay(key, league, day, timeZone);
    expect(result.events.map(game => game.id)).toEqual([event.id]);
    expect(result.removedIds).toEqual(["bbs:cancelled"]);
    expect(result.partial).toBe(true);
  });

  it("paginates complete days and handles HTTP authentication and throttling without leaking the credential", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: Array.from({ length: 200 }, (_, index) => ({ ...apiRow, id: String(index) })) }))
      .mockResolvedValueOnce(Response.json({ data: [apiRow] }))
      .mockResolvedValueOnce(new Response(key, { status: 401 }))
      .mockResolvedValueOnce(new Response(key, { status: 429, headers: { "Retry-After": "180" } }));
    const provider = new BigBallsSportsScheduleProvider(request);
    expect((await provider.fetchDay(key, league, day, timeZone)).events).toHaveLength(201);
    expect(new URL(String(request.mock.calls[1][0])).searchParams.get("offset")).toBe("200");
    await expect(provider.fetchDay(key, league, day, timeZone)).rejects.toMatchObject({ code: "SPORTS_FEED_KEY_REJECTED" });
    await expect(provider.fetchDay(key, league, day, timeZone)).rejects.toMatchObject({ retryMs: 180_000 });
  });
});

function setup() {
  const provider = { fetchDay: vi.fn<SportsScheduleProvider["fetchDay"]>() };
  provider.fetchDay.mockImplementation(async (_key, currentLeague, currentDay) => ({
    events: currentLeague === league && currentDay === day ? [event] : [], partial: false, removedIds: [],
  }));
  const store = { read: vi.fn<SportsScheduleStore["read"]>().mockResolvedValue(null),
    write: vi.fn<SportsScheduleStore["write"]>().mockResolvedValue(), remove: vi.fn<SportsScheduleStore["remove"]>().mockResolvedValue() };
  let now = Date.parse("2026-10-18T01:00:00Z");
  const service = new SportsScheduleService(provider, store, () => now);
  return { service, store, provider, advance: (minutes: number) => { now += minutes * 60_000; } };
}

describe("automatic three-day sports schedule", () => {
  it("uses local calendar days across midnight and a DST transition", () => {
    expect(sportsUpcomingDays(Date.parse(kickoff), timeZone)).toEqual([day, "2026-10-18", "2026-10-19"]);
    expect(sportsUpcomingDays(Date.parse("2026-11-01T03:58:00Z"), timeZone)).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
  });

  it("loads both leagues on connect, caches calls, and restores games before making a network request", async () => {
    const { service, store, provider } = setup();
    expect((await service.state({ mode: "auto", timeZone })).configured).toBe(false);
    expect(provider.fetchDay).not.toHaveBeenCalled();
    await service.update({ action: "connect", key, timeZone });
    const [first, second] = await Promise.all([service.state({ mode: "auto", timeZone }), service.state({ mode: "auto", timeZone })]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ coverage: "complete", stale: false, events: [event] });
    expect(provider.fetchDay).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(first)).not.toContain(key);
    store.read.mockResolvedValue(store.write.mock.lastCall![0]);
    const restored = new SportsScheduleService(provider, store, () => Date.parse("2026-10-18T01:05:00Z"));
    expect((await restored.state({ mode: "cache", timeZone })).events).toEqual([event]);
    expect(provider.fetchDay).toHaveBeenCalledTimes(6);
  });

  it("keeps the last schedule through failures, honors backoff, and accepts explicit cancellations", async () => {
    const { service, provider, advance } = setup();
    await service.update({ action: "connect", key, timeZone });
    await service.state({ mode: "auto", timeZone });
    advance(16);
    provider.fetchDay.mockRejectedValue(new SportsFeedRateLimit(180_000));
    expect(await service.state({ mode: "auto", timeZone })).toMatchObject({ events: [event], stale: true });
    expect(provider.fetchDay).toHaveBeenCalledTimes(8);
    await service.state({ mode: "refresh", timeZone });
    expect(provider.fetchDay).toHaveBeenCalledTimes(8);
    advance(4);
    provider.fetchDay.mockResolvedValue({ events: [], partial: false, removedIds: [event.id] });
    expect(await service.state({ mode: "auto", timeZone })).toMatchObject({ events: [], stale: false });
  });

  it("preserves a working configuration when a replacement key is rejected", async () => {
    const { service, store, provider } = setup();
    await service.update({ action: "connect", key, timeZone });
    provider.fetchDay.mockRejectedValueOnce(new Error("Offline"));
    await expect(service.update({ action: "connect", key: "bbs_live_replacement_key", timeZone })).rejects.toThrow();
    expect(store.write).toHaveBeenCalledTimes(1);
    expect((await service.state({ mode: "cache", timeZone })).configured).toBe(true);
    await service.update({ action: "disconnect" });
    expect((await service.state({ mode: "auto", timeZone })).configured).toBe(false);
  });
});

describe("sports feed protected storage", () => {
  let directory: string | undefined;
  afterEach(async () => {
    if (!directory) return;
    await rm(join(directory, "sports-schedule.safe"), { force: true });
    await rm(join(directory, "sports-schedule.safe.tmp"), { force: true });
    await rmdir(directory);
    directory = undefined;
  });

  it("uses the OS protection abstraction and never falls back to a plaintext key", async () => {
    directory = await mkdtemp(join(tmpdir(), "seen-sports-store-"));
    let protectedValue = "";
    const protector = {
      isAvailable: vi.fn(async () => true),
      encrypt: vi.fn(async (value: string) => { protectedValue = value; return Buffer.from("ciphertext"); }),
      decrypt: async () => ({ result: protectedValue, shouldReEncrypt: false }),
    };
    const store = new SportsScheduleStore(directory, protector);
    const value = { version: 1 as const, key, refreshMinutes: 15 as const, timeZone, slices: [] };
    await store.write(value);
    expect(await readFile(join(directory, "sports-schedule.safe"), "utf8")).toBe("ciphertext");
    expect(await store.read()).toEqual(value);
    protector.isAvailable.mockResolvedValue(false);
    await expect(store.write({ ...value, key: "bbs_live_other_key" })).rejects.toMatchObject({ code: "SPORTS_FEED_STORAGE" });
    expect(await readFile(join(directory, "sports-schedule.safe"), "utf8")).toBe("ciphertext");
  });
});
