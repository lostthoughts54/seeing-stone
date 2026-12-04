import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RtxVideoPreference } from "../../shared/contracts";

export interface RtxVideoPort {
  command(values: string[]): void;
  getProperty(name: string): unknown;
}
export interface RtxDiagnosticEvent { prefix?: string; level?: string; text?: string }
const label = "seeing-stone-rtx";

/** Scale decoded video before libmpv composites subtitles and the player UI. */
export class RtxVideoService {
  private mode: RtxVideoPreference["mode"] = "auto";
  private status: RtxVideoPreference["status"] = "idle";
  private gpu: "pending" | "rtx" | "other" = "pending";
  private scale = 1;
  private failed = false;
  private port: RtxVideoPort | null = null;
  private persistenceTail: Promise<void> = Promise.resolve();

  constructor(private readonly userDataPath: string) {}

  async initialize(): Promise<void> {
    try {
      const value = JSON.parse(await readFile(join(this.userDataPath, "rtx-video.json"), "utf8"));
      if (value.schemaVersion === 1 && (value.mode === "auto" || value.mode === "off")) this.mode = value.mode;
    } catch { /* A missing or malformed preference uses automatic detection. */ }
  }

  get(): RtxVideoPreference {
    return { mode: this.mode, status: this.mode === "off" ? "off" : this.status, scale: this.scale };
  }

  async setMode(mode: RtxVideoPreference["mode"]): Promise<RtxVideoPreference> {
    const operation = this.persistenceTail.then(async () => {
      const path = join(this.userDataPath, "rtx-video.json");
      await mkdir(this.userDataPath, { recursive: true });
      await writeFile(`${path}.tmp`, `${JSON.stringify({ schemaVersion: 1, mode })}\n`, "utf8");
      await rename(`${path}.tmp`, path);
      this.mode = mode;
      // An explicit change can retry a previously unsupported driver operation.
      this.failed = false;
      if (mode === "off") this.removeFilter();
      else if (this.scale <= 1) this.status = this.port ? "waiting" : "idle";
    });
    this.persistenceTail = operation.catch(() => undefined);
    await operation;
    return this.get();
  }

  attach(port: RtxVideoPort): void {
    this.port = port;
    this.gpu = "pending";
    this.scale = 1;
    this.failed = false;
    this.status = "waiting";
  }

  detach(): void {
    this.port = null;
    this.scale = 1;
    this.status = "idle";
  }

  update(events: RtxDiagnosticEvent[], targetWidth: number, targetHeight: number): void {
    const port = this.port;
    if (!port) return;
    for (const event of events) {
      if (event.text?.startsWith("GL_RENDERER=")) {
        this.gpu = /NVIDIA.*\bRTX\b/i.test(event.text) ? "rtx" : "other";
      }
      if (this.scale > 1 && event.prefix === "d3d11vpp") {
        if (event.text?.includes("NVIDIA RTX Super Resolution enabled")) this.status = "enabled";
        if (["warn", "error", "fatal"].includes(event.level ?? "")) this.failed = true;
      }
    }
    if (this.mode === "off") { this.removeFilter(); return; }
    if (this.failed) { this.removeFilter(); this.status = "fallback"; return; }
    if (this.gpu !== "rtx") { this.status = this.gpu === "pending" ? "waiting" : "unsupported"; return; }
    try {
      const params = port.getProperty("video-params") as Record<string, unknown> | null;
      if (!params) { this.status = "waiting"; return; }
      const width = Number(params.dw), height = Number(params.dh);
      // Preserve the existing HDR/tone-mapping path, and avoid forcing an
      // incompatible GPU context for software/copy-back decoders.
      if (params.pixelformat !== "d3d11" || ["pq", "hlg"].includes(String(params.gamma)) ||
          !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        this.removeFilter(); this.status = "unsupported"; return;
      }
      if (!(targetWidth > 0 && targetHeight > 0)) return;
      // Fit the video within the actual output (excluding letterboxing). Never
      // upscale beyond that area only to downsample again, or exceed 2x per axis.
      const scale = Math.floor(Math.min(2, targetWidth / width, targetHeight / height) * 100) / 100;
      if (scale <= 1.05) { this.removeFilter(); this.status = "not-needed"; return; }
      if (scale === this.scale) return;
      port.command(["vf", "add", `@${label}:d3d11vpp=scaling-mode=nvidia:scale=${scale}`]);
      this.scale = scale;
      this.status = "requested";
    } catch {
      this.failed = true;
      this.removeFilter();
      this.status = "fallback";
    }
  }

  private removeFilter(): void {
    if (this.scale <= 1) return;
    try {
      this.port?.command(["vf", "remove", `@${label}`]);
      this.scale = 1;
    } catch {
      // Keep the scale so subsequent polls retry removal after a transient
      // reconfiguration; never clear unrelated filters.
      this.failed = true;
      this.status = "fallback";
    }
  }
}
