import { describe, expect, it, vi } from "vitest";
import { IptvStream } from "../src/main/services/iptvStream";
import { PlaybackProxy } from "../src/main/services/playbackProxy";
import { PlaybackSessionService } from "../src/main/services/playbackSession";
import { PlaybackReportingService } from "../src/main/services/playbackReporting";
import { IptvProviderClient } from "../src/main/services/iptvProviderClient";

const identity = { providerId: "11111111-1111-4111-8111-111111111111", contentType: "live" as const, itemId: "123" };
describe("IPTV ownership and protected transport", () => {
  it("cancels a late resolution when playback is cleared", async () => {
    let finish!: (stream: IptvStream) => void;
    let signal!: AbortSignal;
    const pending = new Promise<IptvStream>(resolve => { finish = resolve; });
    const session = new PlaybackSessionService({} as never, undefined, undefined, undefined, undefined, {
      resolveStream: async (_identity, requestSignal) => { signal = requestSignal; return pending; },
    });
    const started = session.start("iptv:opaque", "start-over", { iptvIdentity: identity });
    await vi.waitFor(() => expect(signal).toBeDefined());
    session.clear(); expect(signal.aborted).toBe(true);
    const stream = new IptvStream("https://provider.test/private.ts"); finish(stream);
    await expect(started).rejects.toMatchObject({ code: "PLAYBACK_CANCELLED" });
    expect(stream.has("root")).toBe(false);
  });
  it.each(["live", "movie", "episode"] as const)("bypasses Jellyfin for %s and revokes the stream on stop", async (contentType) => {
    const itemIdentity = { ...identity, contentType };
    const api = { getDetails: vi.fn(), getMediaSourceCapabilities: vi.fn(), reportAuthoritativePlayback: vi.fn() };
    const stream = new IptvStream("https://provider.test/private.ts");
    const local = { resolve: vi.fn() };
    const session = new PlaybackSessionService(api as never, local, undefined, undefined, undefined, { resolveStream: vi.fn(async () => stream) });
    const source = await session.start("iptv:opaque", "start-over", { iptvIdentity: itemIdentity });
    const contentKind = contentType === "live" ? "live-tv" : "on-demand";
    expect(source.iptvIdentity).toEqual(itemIdentity);
    expect(source.contentKind).toBe(contentKind);
    expect(local.resolve).not.toHaveBeenCalled(); expect(api.getDetails).not.toHaveBeenCalled();
    expect((await session.handle(new Request(source.mediaUrl))).status).toBe(404);
    const capture = vi.fn();
    const reporting = new PlaybackReportingService(api as never, { capture, setActive: vi.fn(), flushCapture: vi.fn() }, { warn: vi.fn() } as never);
    await reporting.acceptAuthoritativeEvent({ kind: "start", itemId: source.itemId, mediaSourceId: source.mediaSourceId, playMethod: "DirectPlay", playSessionId: source.playbackId, positionTicks: 0, paused: false, canSeek: contentKind !== "live-tv", audioStreamIndex: null, subtitleStreamIndex: null, actionKind: "progress", watched: false, iptvIdentity: itemIdentity, contentKind });
    expect(capture).not.toHaveBeenCalled(); expect(api.reportAuthoritativePlayback).not.toHaveBeenCalled();
    session.stop(source.playbackId); expect(stream.has("root")).toBe(false);
  });
  it("retains the recording's tune across a player reopen and rejects a different IPTV stream", async () => {
    const stream = new IptvStream("https://provider.test/live.ts");
    const resolveStream = vi.fn(async () => stream);
    const session = new PlaybackSessionService({} as never, undefined, undefined, undefined, undefined, { resolveStream });
    const first = await session.start("iptv:123", "start-over", { iptvIdentity: identity });
    const recording = session.retainIptvRecording(first.playbackId)!;
    expect(recording.stream).toBe(stream);
    await expect(session.start("iptv:321", "start-over", { iptvIdentity: { ...identity, itemId: "321" } }))
      .rejects.toMatchObject({ code: "IPTV_RECORDING_ACTIVE" });
    expect(session.getState().playbackId).toBe(first.playbackId);
    session.stop(first.playbackId);
    expect(stream.has("root")).toBe(true);
    const reopened = await session.start("iptv:123", "start-over", { iptvIdentity: identity });
    expect(reopened.iptvStream).toBe(stream);
    expect(resolveStream).toHaveBeenCalledTimes(1);
    recording.release();
    expect(stream.has("root")).toBe(true);
    session.stop(reopened.playbackId);
    expect(stream.has("root")).toBe(false);
  });
  it("reserves a scheduled tune without active playback, then shares it when the viewer joins", async () => {
    const stream = new IptvStream("https://provider.test/live.ts");
    const resolveStream = vi.fn(async () => stream);
    const session = new PlaybackSessionService({} as never, undefined, undefined, undefined, undefined, { resolveStream });
    const freeTuner = vi.fn(async () => undefined);
    const recording = session.tuneIptvRecording(identity, new AbortController().signal, freeTuner);
    await expect(session.start("another", "start-over", { iptvIdentity: { ...identity, itemId: "456" } }))
      .rejects.toMatchObject({ code: "IPTV_RECORDING_ACTIVE" });
    const watched = await session.start("same", "start-over", { iptvIdentity: identity });
    expect((await recording).stream).toBe(watched.iptvStream);
    expect(freeTuner).toHaveBeenCalledTimes(1);
    expect(resolveStream).toHaveBeenCalledTimes(1);
    (await recording).release();
    expect(stream.has("root")).toBe(true);
    session.stop(watched.playbackId);
    expect(stream.has("root")).toBe(false);
  });
  it("replaces a stalled live relay without opening two upstream streams", async () => {
    let opened = 0;
    let active = 0;
    const fetcher = vi.fn(async () => {
      active++;
      expect(active).toBe(1);
      const byte = ++opened;
      return new Response(new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(Uint8Array.of(byte)),
        cancel: () => { active--; },
      }), { headers: { "Content-Type": "video/mp2t" } });
    });
    const stream = new IptvStream("https://provider.test/live.ts", fetcher as typeof fetch, true);
    const { signal } = new AbortController();
    try {
      const first = (await stream.fetch("root", signal, undefined, true)).body!.getReader();
      expect(await first.read()).toMatchObject({ value: Uint8Array.of(1) });
      const stalled = first.read();
      stream.refreshLive();
      expect(await stalled).toMatchObject({ done: true });
      const reopened = (await stream.fetch("root", signal, undefined, true)).body!.getReader();
      expect(await reopened.read()).toMatchObject({ value: Uint8Array.of(2) });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { stream.close(); }
  });
  it("shares one MPEG-TS response and keeps recording when the viewer disconnects", async () => {
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller; },
    }), { headers: { "Content-Type": "video/mp2t" } }));
    const stream = new IptvStream("https://provider.test/live.ts", fetcher as typeof fetch, true);
    const viewer = new AbortController();
    const recorder = new AbortController();
    const [video, recording] = await Promise.all([
      stream.fetch("root", viewer.signal, "bytes=0-"),
      stream.fetch("root", recorder.signal, undefined, true),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const videoReader = video.body!.getReader();
    const recordingReader = recording.body!.getReader();
    try {
      upstream.enqueue(Uint8Array.of(1));
      expect((await videoReader.read()).value).toEqual(Uint8Array.of(1));
      expect((await recordingReader.read()).value).toEqual(Uint8Array.of(1));
      // Stop reading from the viewer long enough to fill its relay buffer.
      for (const marker of [2, 3]) {
        const block = new Uint8Array(1024 * 1024);
        block[0] = marker;
        upstream.enqueue(block);
        expect((await recordingReader.read()).value?.[0]).toBe(marker);
      }
      viewer.abort();
      const rejoined = await stream.fetch("root", new AbortController().signal);
      const rejoinedReader = rejoined.body!.getReader();
      upstream.enqueue(Uint8Array.of(4));
      expect((await rejoinedReader.read()).value).toEqual(Uint8Array.of(4));
      expect((await recordingReader.read()).value).toEqual(Uint8Array.of(4));
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { stream.close(); }
  });
  it("coalesces HLS requests and serializes different assets upstream", async () => {
    let active = 0;
    let peak = 0;
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const manifest = new URL(String(input)).pathname === "/live.m3u8";
      const payload = manifest ? "#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n" : "segment";
      active++;
      peak = Math.max(peak, active);
      return new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(payload));
            active--;
            controller.close();
          }, 5);
        },
      }), { headers: { "Content-Type": manifest ? "application/vnd.apple.mpegurl" : "video/mp2t" } });
    });
    const stream = new IptvStream("https://provider.test/live.m3u8", fetcher as typeof fetch, true);
    const { signal } = new AbortController();
    try {
      const [viewer, recorder] = await Promise.all([
        stream.fetch("root", signal).then(response => response.text()),
        stream.fetch("root", signal, undefined, true).then(response => response.text()),
      ]);
      expect(viewer).toBe(recorder);
      const paths = viewer.trim().split("\n").filter(line => line.startsWith("/"));
      expect(paths).toHaveLength(2);
      const segments = await Promise.all([...paths, ...paths].map(path => stream.fetch(path, signal).then(response => response.text())));
      expect(segments).toEqual(["segment", "segment", "segment", "segment"]);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(peak).toBe(1);
    } finally { stream.close(); }
  });
  it("reloads HLS playlists and segments on a retune even when the provider reuses their URLs", async () => {
    let segment = 0;
    const fetcher = vi.fn(async (input: URL | RequestInfo) => new URL(String(input)).pathname.endsWith(".m3u8")
      ? new Response("#EXTM3U\n#EXTINF:4,\nsegment.ts\n", { headers: { "Content-Type": "application/vnd.apple.mpegurl" } })
      : new Response(String(++segment)));
    const stream = new IptvStream("https://provider.test/live.m3u8", fetcher as typeof fetch, true);
    const { signal } = new AbortController();
    const readSegment = async () => {
      const playlist = await (await stream.fetch("root", signal)).text();
      const path = playlist.trim().split("\n").at(-1)!;
      return (await stream.fetch(path, signal)).text();
    };
    try {
      expect(await readSegment()).toBe("1");
      expect(await readSegment()).toBe("1");
      stream.refreshLive();
      expect(await readSegment()).toBe("2");
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally { stream.close(); }
  });
  it("rewrites nested HLS, keys and maps into opaque loopback capabilities", async () => {
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("master.m3u8")) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvariant.m3u8?password=private\n', { headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
      if (path.endsWith("variant.m3u8")) return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key?password=private"\n#EXT-X-MAP:URI="init?password=private"\n#EXTINF:5,\nsegment.ts?password=private\n');
      return new Response(new Uint8Array([1, 2, 3]));
    });
    const stream = new IptvStream("https://provider.test/master.m3u8", fetcher as typeof fetch);
    const handle = vi.fn(); const proxy = new PlaybackProxy({ handle } as never);
    const target = await proxy.open({ source: "server", externalSubtitles: [], iptvStream: stream } as never);
    try {
      const master = await (await fetch(target.media)).text(); expect(master).not.toMatch(/private|provider\.test|password/);
      const variant = await (await fetch(new URL(master.trim().split("\n").at(-1)!, target.media))).text();
      expect(variant).not.toMatch(/private|provider\.test|password/);
      const paths = [...variant.matchAll(/URI="([^"]+)"/g)].map(m => m[1]); paths.push(variant.trim().split("\n").at(-1)!);
      for (const path of paths) expect(new Uint8Array(await (await fetch(new URL(path, target.media))).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      expect(handle).not.toHaveBeenCalled();
    } finally { stream.close(); await proxy.close(); }
  });
  it("rejects unsupported HLS resources without leaking upstream errors", async () => {
    const stream = new IptvStream("https://provider.test/private.m3u8", vi.fn(async () => new Response('#EXTM3U\nfile:///private\n')) as typeof fetch);
    await expect(stream.fetch("root", new AbortController().signal)).rejects.toMatchObject({ code: "IPTV_STREAM_UNAVAILABLE" });
  });
  it("decodes multilingual EPG with UTC epochs and strips private provider data", async () => {
    const now = Math.floor(Date.now() / 1000);
    const client = new IptvProviderClient(vi.fn(async () => new Response(JSON.stringify({ epg_listings: [{ title: Buffer.from("日本語 private-pass").toString("base64"), description: Buffer.from("News").toString("base64"), start_timestamp: now, stop_timestamp: now + 3600 }, { title: "bad", start_timestamp: now, stop_timestamp: now - 1 }] }))) as typeof fetch);
    const result = await client.schedule({ kind: "xtream", name: "Test", address: "https://provider.test", username: "viewer", password: "private-pass" }, "123", new AbortController().signal);
    expect(result.programmes).toHaveLength(1); expect(result.programmes[0].title).toBe("日本語 [private]");
    expect(Date.parse(result.programmes[0].startUtc)).toBe(now * 1000);
  });
});
