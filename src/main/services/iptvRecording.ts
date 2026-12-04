import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, stat, unlink } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { IptvRecordingUpdate } from "../../shared/iptv";
import { AppError } from "./errors";
import { MpvIpcClient } from "./mpvIpc";
import type { PlaybackProxy } from "./playbackProxy";
import type { PlaybackSessionService } from "./playbackSession";

interface RecordingJob {
  abort: AbortController;
  source: NonNullable<ReturnType<PlaybackSessionService["retainIptvRecording"]>>;
  startup?: Promise<void>;
  output?: string;
  child?: ChildProcess;
  exited?: Promise<void>;
  ipc?: MpvIpcClient;
  running: boolean;
  finishing?: Promise<void>;
}

export class IptvRecordingService {
  private job: RecordingJob | null = null;

  constructor(
    private readonly executable: string | null,
    private readonly playback: Pick<PlaybackSessionService, "retainIptvRecording">,
    private readonly proxy: PlaybackProxy,
    private readonly chooseFile: () => Promise<string | null>,
    private readonly notify: (update: IptvRecordingUpdate) => void,
  ) {}

  async start(playbackId: string): Promise<void> {
    const executable = this.executable;
    if (!executable) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "The bundled recording engine is unavailable.", 503);
    if (this.job) throw new AppError("IPTV_RECORDING_ACTIVE", "Stop the current IPTV recording before starting another.", 409);
    const source = this.playback.retainIptvRecording(playbackId);
    if (!source) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "Open a Direct IPTV live channel to record it.", 422);
    const job: RecordingJob = { source, abort: new AbortController(), running: false };
    this.job = job;
    job.startup = this.begin(job, executable);
    await job.startup;
  }

  private async begin(job: RecordingJob, executable: string): Promise<void> {
    try {
      const { signal } = job.abort;
      const chosen = await new Promise<string | null>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        this.chooseFile().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
      signal.throwIfAborted();
      if (!chosen) { await this.finish(job, false); return; }
      const output = extname(chosen).toLowerCase() === ".mkv" ? chosen : `${chosen}.mkv`;
      await open(output, "wx").then(async (file) => {
        job.output = output;
        await file.close();
      }).catch((error: NodeJS.ErrnoException) => {
        throw new AppError("IPTV_RECORDING_OUTPUT", error.code === "EEXIST"
          ? "Choose a new filename for this recording."
          : "The selected recording file could not be created.", 422);
      });
      job.abort.signal.throwIfAborted();
      const media = await this.proxy.openIptv(job.source.stream, true);
      job.abort.signal.throwIfAborted();
      const pipe = `\\\\.\\pipe\\seeing-stone-recording-${randomUUID()}`;
      const child = spawn(executable, [
        "--no-config", "--load-scripts=no", "--terminal=no", "--vo=null", "--ao=null", "--untimed",
        "--idle=yes", `--input-ipc-server=${pipe}`, `--stream-record=${output}`,
      ], { windowsHide: true, stdio: "ignore" });
      job.child = child;
      job.exited = new Promise<void>((resolve) => { child.once("error", resolve); child.once("close", resolve); });
      void job.exited.then(() => { if (job.running) void this.finish(job, true); });

      const ipc = new MpvIpcClient();
      job.ipc = ipc;
      await ipc.connect(pipe, 5000);
      job.abort.signal.throwIfAborted();
      let ended = false;
      ipc.onMessage((event) => {
        if (event.event !== "end-file") return;
        ended = true;
        if (job.running) void this.finish(job, true);
      });
      await ipc.command(["loadfile", media, "replace"]);
      const deadline = Date.now() + 20_000;
      while (!ended && child.exitCode === null && Date.now() < deadline) {
        job.abort.signal.throwIfAborted();
        if ((await stat(output)).size > 0) {
          job.abort.signal.throwIfAborted();
          if (ended) break;
          job.running = true;
          this.notify({ fileName: basename(output), outcome: "recording", identity: job.source.identity });
          return;
        }
        await delay(150, undefined, { signal: job.abort.signal });
      }
      throw new Error("No recording data was received.");
    } catch (error) {
      await this.finish(job, false);
      if (error instanceof AppError) throw error;
      throw new AppError("IPTV_RECORDING_FAILED", "The live stream could not be saved to the recording file.", 502);
    }
  }

  async stop(): Promise<void> {
    const job = this.job;
    if (!job) return;
    if (!job.running) {
      job.abort.abort();
      await job.startup?.catch(() => undefined);
    }
    if (this.job === job) await this.finish(job, false);
  }

  private finish(job: RecordingJob, interrupted: boolean): Promise<void> {
    if (job.finishing) return job.finishing;
    job.abort.abort();
    job.finishing = (async () => {
      const child = job.child;
      let forced = false;
      if (child && job.exited) {
        void job.ipc?.command(["quit"]).catch(() => undefined);
        const timeout = setTimeout(() => { forced = child.kill(); }, 3000);
        try { await job.exited; } finally { clearTimeout(timeout); }
      }
      job.ipc?.close();
      try { await this.proxy.close(); } finally { job.source.release(); }
      if (job.output) {
        const bytes = (await stat(job.output).catch(() => null))?.size ?? 0;
        if (!bytes) await unlink(job.output).catch(() => undefined);
        if (job.running) {
          this.notify({ fileName: basename(job.output), outcome: interrupted || forced || !bytes ? "interrupted" : "saved" });
        }
      }
    })().finally(() => { if (this.job === job) this.job = null; });
    return job.finishing;
  }
}
