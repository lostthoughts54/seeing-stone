import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, stat, unlink } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { IptvPlayableIdentity, IptvRecordingUpdate } from "../../shared/iptv";
import { AppError } from "./errors";
import { MpvIpcClient } from "./mpvIpc";
import type { PlaybackProxy } from "./playbackProxy";
import type { IptvRecordingSource, PlaybackSessionService } from "./playbackSession";

const STALL_MS = 30_000;
const RETRY_MS = 2_000;
const MANUAL_RECOVERY_MS = 120_000;

interface ScheduledCapture {
  identity: IptvPlayableIdentity;
  output: string;
  end: number;
  signal: AbortSignal;
  progress(status: "recording" | "reconnecting"): void;
  freeTuner(): Promise<void>;
}

export class IptvRecordingService {
  private job: { abort: AbortController; done: Promise<unknown> } | null = null;
  private scheduled = false;

  constructor(
    private readonly executable: string | null,
    private readonly playback: Pick<PlaybackSessionService, "retainIptvRecording" | "tuneIptvRecording">,
    private readonly proxy: PlaybackProxy,
    private readonly chooseFile: () => Promise<string | null>,
    private readonly notify: (update: IptvRecordingUpdate) => void,
  ) {}

  assertAvailable(): string {
    if (!this.executable) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "The bundled recording engine is unavailable.", 503);
    return this.executable;
  }

  async start(playbackId: string): Promise<void> {
    const executable = this.assertAvailable();
    if (this.job || this.scheduled) throw new AppError("IPTV_RECORDING_ACTIVE", "An IPTV recording is already using the tuner.", 409);
    const source = this.playback.retainIptvRecording(playbackId);
    if (!source) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "Open a Direct IPTV live channel to record it.", 422);
    let ready!: () => void;
    let failed!: (error: unknown) => void;
    const started = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
    void this.run(async (signal) => {
      let recordingOwnsSource = false;
      try {
        const chosen = await this.chooseManualFile(signal);
        if (!chosen) { ready(); return; }
        const output = extname(chosen).toLowerCase() === ".mkv" ? chosen : `${chosen}.mkv`;
        recordingOwnsSource = true;
        await this.capture(executable, output, signal, async () => source, undefined, (status) => {
          if (status === "recording") ready();
        }, source);
        if (signal.aborted) ready();
        else failed(new AppError("IPTV_RECORDING_FAILED", "The live stream could not be saved to the recording file.", 502));
      } catch (error) {
        if (signal.aborted) ready();
        else failed(error);
      } finally { if (!recordingOwnsSource) source.release(); }
    });
    await started;
  }

  async recordScheduled(capture: ScheduledCapture): Promise<{ partial: boolean }> {
    const executable = this.assertAvailable();
    capture.signal.throwIfAborted();
    if (this.scheduled) throw new AppError("IPTV_RECORDING_ACTIVE", "A scheduled IPTV recording is already running.", 409);
    this.scheduled = true;
    try {
      await this.stop();
      capture.signal.throwIfAborted();
      const deadline = AbortSignal.timeout(Math.max(0, capture.end - Date.now()));
      return await this.run((stop) => {
        const signal = AbortSignal.any([capture.signal, deadline, stop]);
        return this.capture(executable, capture.output, signal,
          () => this.playback.tuneIptvRecording(capture.identity, signal, capture.freeTuner), capture.end, capture.progress);
      });
    } finally { this.scheduled = false; }
  }

  async stop(): Promise<void> {
    const job = this.job;
    job?.abort.abort();
    await job?.done.catch(() => undefined);
  }

  private run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const done = Promise.resolve().then(() => work(abort.signal)).finally(() => { this.job = null; });
    this.job = { abort, done };
    return done;
  }

  private async chooseManualFile(signal: AbortSignal): Promise<string | null> {
    signal.throwIfAborted();
    let cancel: () => void = () => {};
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    signal.addEventListener("abort", cancel, { once: true });
    try { return await Promise.race([this.chooseFile(), cancelled]); }
    finally { signal.removeEventListener("abort", cancel); }
  }

  private async capture(
    executable: string, output: string, signal: AbortSignal, tune: () => Promise<IptvRecordingSource>,
    end: number | undefined, progress: ScheduledCapture["progress"], source?: IptvRecordingSource,
  ): Promise<{ partial: boolean }> {
    const scheduled = end !== undefined;
    let partNumber = 1;
    let announced = false;
    let partial = false;
    let retryUntil = end ?? Date.now() + STALL_MS + 10_000;
    let failures = 0;
    try {
      while (!signal.aborted && Date.now() < retryUntil) {
        if (!source) {
          try { source = await tune(); }
          catch (error) {
            if (signal.aborted) break;
            if (error instanceof AppError && ["IPTV_NOT_FOUND", "IPTV_CHANNEL_HEADING"].includes(error.code)) throw error;
          }
        }
        if (source && !signal.aborted) {
          const part = await this.reservePart(output, partNumber, scheduled || partNumber > 1);
          const stream = source.stream;
          const result = await this.capturePart(executable, part.path, stream, signal, () => {
            progress("recording");
            failures = 0;
            if (!announced && !scheduled) this.notify({ fileName: basename(output), outcome: "recording", identity: source!.identity });
            announced = true;
          });
          partNumber = part.number + Number(result.saved);
          partial ||= result.interrupted;
          if (signal.aborted || (end !== undefined && Date.now() >= end)) break;
          stream.refreshLive();
          if (announced && result.saved && !scheduled) retryUntil = Date.now() + MANUAL_RECOVERY_MS;
        }
        if (signal.aborted) break;
        partial = true;
        progress("reconnecting");
        const wait = Math.min(15_000, RETRY_MS * 2 ** Math.min(failures++, 3), retryUntil - Date.now());
        if (wait > 0) await delay(wait, undefined, { signal }).catch(() => undefined);
      }
    } catch (error) {
      partial = true;
      if (!announced || scheduled) throw error;
    } finally {
      source?.release();
      if (announced && !scheduled) this.notify({ fileName: basename(output), outcome: partial ? "interrupted" : "saved" });
    }
    return { partial: partial || !announced || (scheduled && Date.now() < end) };
  }

  private async reservePart(output: string, number: number, skipExisting: boolean): Promise<{ path: string; number: number }> {
    const extension = extname(output);
    for (;; number++) {
      const path = number === 1 ? output : `${output.slice(0, -extension.length)} - part ${number}${extension}`;
      try {
        const file = await open(path, "wx");
        await file.close();
        return { path, number };
      } catch (error) {
        const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
        if (exists && skipExisting) continue;
        throw new AppError("IPTV_RECORDING_OUTPUT", exists ? "Choose a new filename for this recording."
          : "The recording file could not be created.", 422);
      }
    }
  }

  private async capturePart(
    executable: string, output: string, stream: IptvRecordingSource["stream"], signal: AbortSignal, onData: () => void,
  ): Promise<{ saved: boolean; interrupted: boolean }> {
    let child: ChildProcess | undefined;
    let exited: Promise<void> | undefined;
    let forced = false;
    let interrupted: boolean;
    let bytes = 0;
    const ipc = new MpvIpcClient();
    const ended = new AbortController();
    const active = AbortSignal.any([signal, ended.signal]);
    try {
      active.throwIfAborted();
      const media = await this.proxy.openIptv(stream, true);
      active.throwIfAborted();
      const pipe = `\\\\.\\pipe\\seeing-stone-recording-${randomUUID()}`;
      child = spawn(executable, [
        "--no-config", "--load-scripts=no", "--terminal=no", "--vo=null", "--ao=null", "--untimed",
        "--idle=yes", `--input-ipc-server=${pipe}`, `--stream-record=${output}`,
      ], { windowsHide: true, stdio: "ignore" });
      exited = new Promise<void>((resolve) => {
        const exit = () => { ended.abort(); resolve(); };
        child!.once("error", exit); child!.once("close", exit);
      });
      await ipc.connect(pipe, 5000);
      active.throwIfAborted();
      ipc.onMessage((event) => { if (event.event === "end-file") ended.abort(); });
      void ipc.command(["loadfile", media, "replace"]).catch(() => ended.abort());
      let lastWrite = performance.now();
      while (!active.aborted && performance.now() - lastWrite < STALL_MS) {
        const size = (await stat(output)).size;
        if (size > bytes) {
          if (bytes === 0) onData();
          bytes = size;
          lastWrite = performance.now();
        }
        await delay(500, undefined, { signal: active });
      }
    } catch { /* A stalled or closed input is retried with a fresh channel connection. */ }
    finally {
      interrupted = !signal.aborted;
      if (child && exited) {
        void ipc.command(["quit"]).catch(() => undefined);
        const disconnect = setTimeout(() => { void this.proxy.close().catch(() => undefined); }, 1000);
        const kill = setTimeout(() => { forced = child!.kill(); }, 3500);
        try { await exited; } finally { clearTimeout(disconnect); clearTimeout(kill); }
      }
      ipc.close();
      await this.proxy.close();
    }
    const saved = ((await stat(output).catch(() => null))?.size ?? 0) > 0;
    if (saved && bytes === 0) onData();
    else if (!saved) await unlink(output).catch(() => undefined);
    return { saved, interrupted: interrupted || forced };
  }
}
