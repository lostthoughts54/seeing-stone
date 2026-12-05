import { randomUUID } from "node:crypto";
import { AppError } from "./errors";
import { IptvLiveRelay } from "./iptvLiveRelay";

interface HlsResource {
  body: Buffer<ArrayBuffer> | null;
  headers: Headers;
  status: number;
  expiresAt: number;
}

const HLS_CACHE_BYTES = 64 * 1024 * 1024;
const HLS_MANIFEST = /mpegurl/i;

async function readBounded(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer<ArrayBuffer>> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks, bytes);
      bytes += part.value.length;
      if (bytes > limit) throw new Error("Resource is too large.");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

/** Main-only stream capability. Upstream URLs never reach mpv, IPC, or logs. */
export class IptvStream {
  private readonly lifetime = new AbortController();
  private readonly resources = new Map<string, string>();
  private readonly paths = new Map<string, string>();
  private readonly hlsCache = new Map<string, HlsResource>();
  private readonly hlsPending = new Map<string, Promise<HlsResource>>();
  private hlsCacheBytes = 0;
  private hlsTail: Promise<void> = Promise.resolve();
  private liveRoot?: Promise<IptvLiveRelay | null>;
  private relay?: IptvLiveRelay;
  private liveConnection = new AbortController();
  private owners = 1;
  private ownerClosed = false;

  constructor(address: string, private readonly fetcher: typeof fetch = fetch, private readonly live = false) { this.resources.set("root", address); }

  retain(): (() => void) | null {
    if (!this.owners) return null;
    this.owners++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  close(): void {
    if (this.ownerClosed) return;
    this.ownerClosed = true;
    this.release();
  }

  private release(): void {
    if (--this.owners > 0) return;
    this.lifetime.abort();
    this.resetLiveConnection();
    this.resources.clear();
    this.paths.clear();
  }

  refreshLive(): void {
    if (this.live && this.owners) this.resetLiveConnection();
  }

  private resetLiveConnection(): void {
    this.relay?.close();
    this.liveConnection.abort();
    this.liveConnection = new AbortController();
    this.relay = undefined;
    this.liveRoot = undefined;
    this.hlsPending.clear();
    this.hlsCache.clear();
    this.hlsCacheBytes = 0;
  }

  has(path: string): boolean { return this.resources.has(path); }

  async fetch(path: string, signal: AbortSignal, range?: string, recording = false, head = false): Promise<Response> {
    if (!this.has(path)) return new Response(null, { status: 404 });
    const connection = AbortSignal.any([this.lifetime.signal, this.liveConnection.signal]);
    const combined = AbortSignal.any([signal, connection]);
    if (!this.live) return this.fetchUpstream(path, combined, range);
    try {
      if (path === "root") {
        const root = this.liveRoot ??= this.openLiveRoot(connection);
        const relay = await root.catch((error: unknown) => {
          if (this.liveRoot === root) this.liveRoot = undefined;
          throw error;
        });
        combined.throwIfAborted();
        if (relay) {
          return new Response(head ? null : relay.subscribe(combined, recording), { headers: { "Content-Type": relay.contentType } });
        }
      }
      const resource = await this.getHlsResource(connection, path, path === "root" ? undefined : range);
      combined.throwIfAborted();
      return new Response(head ? null : resource.body, { headers: resource.headers, status: resource.status });
    } catch {
      throw new AppError("IPTV_STREAM_UNAVAILABLE", "This IPTV stream could not be opened. Try again shortly.", 502);
    }
  }

  private async openLiveRoot(connection: AbortSignal): Promise<IptvLiveRelay | null> {
    const timeout = new AbortController();
    const deadline = setTimeout(() => timeout.abort(), 25_000);
    try {
      const signal = AbortSignal.any([connection, timeout.signal]);
      const response = await this.fetchUpstream("root", signal);
      if (signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        signal.throwIfAborted();
      }
      if (HLS_MANIFEST.test(response.headers.get("content-type") ?? "")) {
        await this.cacheHlsResource("root", response, signal);
        return null;
      }
      if (!response.body) throw new Error("No live stream.");
      this.relay = new IptvLiveRelay(response);
      return this.relay;
    } finally { clearTimeout(deadline); }
  }

  private getHlsResource(connection: AbortSignal, path: string, range?: string): Promise<HlsResource> {
    const key = range ? `${path}:${range}` : path;
    const cached = this.hlsCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached);
    const pending = this.hlsPending.get(key);
    if (pending) return pending;
    // HLS still has one provider session. Share playlist and segment replies,
    // and finish each upstream request before starting the next one.
    const download = this.hlsTail.then(async () => {
      const signal = AbortSignal.any([connection, AbortSignal.timeout(25_000)]);
      signal.throwIfAborted();
      return this.cacheHlsResource(key, await this.fetchUpstream(path, signal, range), signal);
    }).finally(() => { if (this.hlsPending.get(key) === download) this.hlsPending.delete(key); });
    this.hlsPending.set(key, download);
    this.hlsTail = download.then(() => undefined, () => undefined);
    return download;
  }

  private async cacheHlsResource(key: string, response: Response, signal: AbortSignal): Promise<HlsResource> {
    const manifest = HLS_MANIFEST.test(response.headers.get("content-type") ?? "");
    const body = response.body ? await readBounded(response.body, manifest ? 2 * 1024 * 1024 : HLS_CACHE_BYTES) : null;
    signal.throwIfAborted();
    const cached = { body, headers: response.headers, status: response.status, expiresAt: Date.now() + (manifest ? 750 : 60_000) };
    if (response.ok) {
      this.hlsCacheBytes -= this.hlsCache.get(key)?.body?.length ?? 0;
      this.hlsCache.delete(key);
      this.hlsCache.set(key, cached);
      this.hlsCacheBytes += body?.length ?? 0;
      while (this.hlsCacheBytes > HLS_CACHE_BYTES || this.hlsCache.size > 256) {
        const oldest = this.hlsCache.entries().next().value!;
        this.hlsCache.delete(oldest[0]);
        this.hlsCacheBytes -= oldest[1].body?.length ?? 0;
      }
    }
    return cached;
  }

  private async fetchUpstream(path: string, combined: AbortSignal, range?: string): Promise<Response> {
    const address = this.resources.get(path);
    if (!address) return new Response(null, { status: 404 });
    let url = new URL(address);
    try {
      for (let redirects = 0; redirects <= 5; redirects++) {
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25000);
        let response: Response;
        try { response = await this.fetcher(url, { signal: AbortSignal.any([combined, controller.signal]), redirect: "manual", headers: range ? { Range: range } : {} }); }
        finally { clearTimeout(timer); }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location"); await response.body?.cancel();
          if (!location) throw new Error();
          const next = new URL(location, url);
          if (url.protocol === "https:" && next.protocol !== "https:") throw new Error();
          url = next; continue;
        }
        if (response.status === 416 && range) return response;
        if (!response.ok) { await response.body?.cancel(); throw new Error(); }
        if (HLS_MANIFEST.test(response.headers.get("content-type") ?? "") || /\.m3u8$/i.test(url.pathname)) {
          if (!response.body) throw new Error();
          const text = (await readBounded(response.body, 2 * 1024 * 1024)).toString("utf8");
          combined.throwIfAborted();
          if (!text.trimStart().startsWith("#EXTM3U") || text.includes("{$")) throw new Error();
          const capability = (value: string) => {
            const upstream = new URL(value, url);
            if (!["http:", "https:"].includes(upstream.protocol) || upstream.username || upstream.password || (url.protocol === "https:" && upstream.protocol !== "https:")) throw new Error();
            let result = this.paths.get(upstream.href);
            if (!result) {
              if (this.paths.size >= 20000) {
                const oldest = this.paths.entries().next().value!;
                this.paths.delete(oldest[0]); this.resources.delete(oldest[1]);
              }
              result = `/${randomUUID()}`; this.paths.set(upstream.href, result); this.resources.set(result, upstream.href);
            }
            return result;
          };
          const rewritten = text.split(/\r?\n/).map(line => {
            if (!line.trim()) return line;
            if (!line.startsWith("#")) return capability(line.trim());
            return line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${capability(uri)}"`);
          }).join("\n");
          return new Response(rewritten, { headers: { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" } });
        }
        return response;
      }
    } catch { /* Fixed error prevents provider URL/credentials escaping through fetch exceptions. */ }
    throw new AppError("IPTV_STREAM_UNAVAILABLE", "This IPTV stream could not be opened. Try again shortly.", 502);
  }
}
