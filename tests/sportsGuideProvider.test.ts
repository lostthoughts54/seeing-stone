import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { SportsGuideProvider } from "../src/main/services/sportsGuideProvider";
import { SportsScheduleService, type SportsScheduleStore } from "../src/main/services/sportsSchedule";
import type { SportsScheduleProvider } from "../src/main/services/sportsScheduleProvider";

const url = "https://epgtalk.com/Sports_guide.xml.gz";
const now = Date.parse("2026-12-03T18:10:00Z");
const timeZone = "America/New_York";
const guideXml = `<?xml version="1.0"?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv>
  <programme channel="Longhorns.ncaaf" start="20261205210000 +0000"><title>🏈🎓 [NCAAF] Texas Longhorns at Georgia Bulldogs</title><desc>Some team details.</desc></programme>
  <programme channel="Bulldogs.ncaaf" start="20261205210000 +0000"><title>🏈🎓 [NCAAF] Texas Longhorns at Georgia Bulldogs</title><desc>Georgia Bulldogs (11-1). TV: ABC.</desc></programme>
  <programme channel="Rams.nfl" start="20261204011500 +0000"><title>Kansas City 🏈 [NFL] Chiefs at Los Angeles 🏈 [NFL] Rams</title><desc>NFL football. TV: Prime Video.</desc></programme>
  <programme channel="Longhorns.ncaaf" start="20261205170000 +0000"><title>🏈🎓 [NCAAF] College Football</title><desc>TV: FOX.</desc></programme>
  <programme channel="Rams.nfl" start="20261205040000 +0000"><title>[NFL] Chiefs at Rams Replay</title><desc>TV: FOX.</desc></programme>
</tv>`;
const response = (xml = guideXml) => new Response(new Uint8Array(gzipSync(xml)));

describe("EPGTalk account-free sports guide", () => {
  it("reads named matchups and channels from compressed XMLTV with no key or raw guide text in the event model", async () => {
    const request = vi.fn<typeof fetch>(async () => response());
    const result = await new SportsGuideProvider(request).fetchGuide(url);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({ league: "ncaaf", away: "Texas Longhorns", home: "Georgia Bulldogs", startUtc: "2026-12-05T21:00:00.000Z", broadcasts: [{ network: "ABC" }] });
    expect(result.events[1]).toMatchObject({ league: "nfl", away: "Kansas City Chiefs", home: "Los Angeles Rams", broadcasts: [{ network: "Prime Video" }] });
    expect(JSON.stringify(result.events)).not.toContain("(11-1)");
    expect(Buffer.from(result.compressedXml, "base64")).toEqual(gzipSync(guideXml));
    expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }));
    expect(request.mock.calls[0][1]).not.toHaveProperty("headers");
  });

  it("rejects an arbitrary URL and XML entity declarations", async () => {
    const request = vi.fn<typeof fetch>(async () => response(`<!DOCTYPE tv [<!ENTITY input "bad">]><tv></tv>`));
    const provider = new SportsGuideProvider(request);
    await expect(provider.fetchGuide("https://example.test/sports.xml.gz")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    await expect(provider.fetchGuide(url)).rejects.toMatchObject({ code: "SPORTS_GUIDE_FEED_UNAVAILABLE" });
  });

  it("filters the three-day window, preserves cached games on failure, and enforces the refresh limit after restart", async () => {
    const provider = { fetchDay: vi.fn<SportsScheduleProvider["fetchDay"]>() };
    const store = { read: vi.fn<SportsScheduleStore["read"]>().mockResolvedValue(null),
      write: vi.fn<SportsScheduleStore["write"]>().mockResolvedValue(), remove: vi.fn<SportsScheduleStore["remove"]>().mockResolvedValue() };
    let clock = now;
    const request = vi.fn<typeof fetch>(async () => response());
    const guide = new SportsGuideProvider(request);
    const service = new SportsScheduleService(provider, store, () => clock, guide);
    await service.update({ action: "connect-guide", url });
    expect(await service.state({ mode: "refresh", timeZone })).toMatchObject({ source: "guide", coverage: "partial", stale: false, events: [{ league: "nfl" }, { league: "ncaaf" }] });
    expect(request).toHaveBeenCalledTimes(1);
    expect(provider.fetchDay).not.toHaveBeenCalled();
    store.read.mockResolvedValue(store.write.mock.lastCall![0]);
    const restarted = new SportsScheduleService(provider, store, () => clock, guide);
    await restarted.state({ mode: "refresh", timeZone });
    expect(request).toHaveBeenCalledTimes(1);
    clock += 12 * 60 * 60 * 1000;
    request.mockResolvedValueOnce(new Response("Busy", { status: 503 }));
    expect(await restarted.state({ mode: "auto", timeZone })).toMatchObject({ stale: true, events: [{ league: "ncaaf" }] });
    expect(request).toHaveBeenCalledTimes(2);
    store.read.mockResolvedValue(store.write.mock.lastCall![0]);
    const offlineRestart = new SportsScheduleService(provider, store, () => clock, guide);
    await offlineRestart.state({ mode: "refresh", timeZone });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
