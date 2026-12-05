import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  iptvRecordingScheduleSchema, iptvProviderIdSchema, type IptvPlayableIdentity, type IptvRecordingSchedule,
  type IptvRecordingScheduleInput,
} from "../../shared/iptv";
import { AppError } from "./errors";
import type { IptvRecordingService } from "./iptvRecording";

const dateTime = z.string().datetime();
const schedulesSchema = z.array(z.object({
  id: z.string().uuid(), providerId: iptvProviderIdSchema, channelId: z.string(),
  title: z.string(), channelName: z.string(), startUtc: dateTime, endUtc: dateTime,
  status: z.enum(["scheduled", "completed", "partial", "missed", "failed", "cancelled"]),
  started: z.boolean(), parts: z.number().int().nonnegative(),
}));
type Schedule = z.infer<typeof schedulesSchema>[number];
type Capture = Parameters<IptvRecordingService["recordScheduled"]>[0];
const CLOCK_CHECK_MS = 15_000;

export class IptvRecordingScheduleService {
  private schedules?: Schedule[];
  private needsSave = false;
  private tail: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private active?: {
    id: string;
    abort: AbortController;
    status: "starting" | "recording" | "reconnecting";
    done: Promise<void>;
  };

  constructor(
    private readonly storagePath: string,
    private readonly root: string,
    private readonly recorder: Pick<IptvRecordingService, "assertAvailable" | "recordScheduled">,
    private readonly channelName: (providerId: string, channelId: string) => Promise<string>,
    private readonly freeTuner: (identity: IptvPlayableIdentity) => Promise<void>,
    private readonly openFolder: (path: string) => Promise<string>,
    private readonly warn: () => void,
  ) {}

  start(): void { this.arm(0); }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.active?.abort.abort();
    await this.tail;
    await this.active?.done;
  }

  create(input: IptvRecordingScheduleInput): Promise<void> {
    this.recorder.assertAvailable();
    const parsed = iptvRecordingScheduleSchema.parse(input);
    return this.exclusive(async (schedules) => {
      const start = Date.parse(parsed.startUtc);
      const end = Date.parse(parsed.endUtc);
      if (end <= Date.now()) throw new AppError("IPTV_RECORDING_TIME", "Choose an end time in the future.", 422);
      if (schedules.some((entry) => entry.status === "scheduled" && Date.parse(entry.startUtc) < end && start < Date.parse(entry.endUtc))) {
        throw new AppError("IPTV_RECORDING_OVERLAP", "Another IPTV recording is scheduled during that time.", 409);
      }
      const channelName = await this.channelName(parsed.providerId, parsed.channelId);
      const schedule: Schedule = {
        ...parsed, id: randomUUID(), channelName, title: parsed.title ?? channelName,
        status: "scheduled", started: false, parts: 0,
      };
      if (this.closed) throw new AppError("APPLICATION_CLOSING", "Seeing Stone is closing.", 409);
      await this.save([...schedules, schedule]);
      if (!this.active) this.arm(0);
    });
  }

  list(): Promise<IptvRecordingSchedule[]> {
    return this.exclusive(async (schedules) => schedules.map(({ id, title, channelName, startUtc, endUtc, status, parts }) => ({
      id, title, channelName, startUtc, endUtc, parts,
      status: status === "scheduled" && this.active?.id === id ? this.active.status : status,
    })).sort((first, second) => {
      const settled = (status: IptvRecordingSchedule["status"]) => ["scheduled", "starting", "recording", "reconnecting"].includes(status) ? 0 : 1;
      const firstSettled = settled(first.status);
      return firstSettled - settled(second.status) || (firstSettled ? second.startUtc.localeCompare(first.startUtc) : first.startUtc.localeCompare(second.startUtc));
    }));
  }

  async cancel(id: string): Promise<void> {
    const active = await this.exclusive(async (schedules) => {
      const schedule = schedules.find((entry) => entry.id === id && entry.status === "scheduled");
      if (!schedule) throw new AppError("IPTV_RECORDING_NOT_FOUND", "This recording is no longer scheduled.", 404);
      const running = this.active?.id === id ? this.active : undefined;
      const parts = schedule.started ? await this.countParts(schedule) : schedule.parts;
      await this.save(schedules.map((entry) => entry.id === id ? { ...entry, parts, status: "cancelled" } : entry));
      running?.abort.abort();
      if (!running) this.arm(0);
      return running;
    });
    await active?.done;
  }

  async showFolder(id: string): Promise<void> {
    const folder = await this.exclusive(async (schedules) => {
      const schedule = schedules.find((entry) => entry.id === id && entry.parts > 0);
      if (!schedule) throw new AppError("IPTV_RECORDING_NOT_FOUND", "This recording has no saved files.", 404);
      return this.folder(schedule);
    });
    if (await this.openFolder(folder)) throw new AppError("IPTV_RECORDING_OUTPUT", "The recording folder could not be opened.", 422);
  }

  private exclusive<T>(operation: (schedules: Schedule[]) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => operation(this.schedules ??= await this.load()));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<Schedule[]> {
    try { return schedulesSchema.parse(JSON.parse(await readFile(this.storagePath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new AppError("IPTV_RECORDING_STORAGE", "The saved IPTV recording schedule could not be read.", 500);
    }
  }

  private async save(schedules: Schedule[]): Promise<void> {
    const temporary = `${this.storagePath}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(schedules), { mode: 0o600 });
      await rename(temporary, this.storagePath);
      this.schedules = schedules;
      this.needsSave = false;
    } catch { throw new AppError("IPTV_RECORDING_STORAGE", "The IPTV recording schedule could not be saved.", 500); }
  }

  private arm(delay: number): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.exclusive((schedules) => this.check(schedules)).catch(() => { this.warn(); this.arm(CLOCK_CHECK_MS); });
    }, delay);
  }

  private async check(schedules: Schedule[]): Promise<void> {
    if (this.closed || this.active) return;
    if (this.needsSave) await this.save(schedules);
    const now = Date.now();
    const pending = schedules.filter((entry) => entry.status === "scheduled").sort((a, b) => a.startUtc.localeCompare(b.startUtc));
    const expired = pending.filter((entry) => Date.parse(entry.endUtc) <= now);
    if (expired.length) {
      const settled = await Promise.all(expired.map(async (entry): Promise<Schedule> => {
        const parts = entry.started ? await this.countParts(entry) : 0;
        return { ...entry, parts, status: parts ? "partial" : entry.started ? "failed" : "missed" };
      }));
      await this.save(schedules.map((entry) => settled.find((result) => result.id === entry.id) ?? entry));
      this.arm(0);
      return;
    }
    const due = pending[0];
    if (!due) return;
    const wait = Date.parse(due.startUtc) - now;
    if (wait > 0) { this.arm(Math.min(CLOCK_CHECK_MS, wait)); return; }
    if (!due.started) await this.save(schedules.map((entry) => entry === due ? { ...entry, started: true } : entry));
    if (this.closed) return;
    const abort = new AbortController();
    const active = { id: due.id, abort, status: "starting" as const, done: Promise.resolve() };
    this.active = active;
    active.done = this.record(due, abort.signal).catch(this.warn).finally(() => { this.active = undefined; this.arm(0); });
  }

  private folder(schedule: Schedule): string {
    const title = [...schedule.title.replace(/[^\p{L}\p{N} _-]/gu, " ").trim()].slice(0, 45).join("") || "IPTV recording";
    return join(this.root, `${title} ${schedule.startUtc.slice(0, 16).replace(/[:T]/g, "-")} ${schedule.id}`);
  }

  private async countParts(schedule: Schedule): Promise<number> {
    const folder = this.folder(schedule);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const parts = entries.filter((entry) => entry.isFile() && /^Recording(?: - part \d+)?\.mkv$/.test(entry.name));
    const sizes = await Promise.all(parts.map(async (entry) => (await stat(join(folder, entry.name)).catch(() => null))?.size ?? 0));
    return sizes.filter(Boolean).length;
  }

  private async record(schedule: Schedule, signal: AbortSignal): Promise<void> {
    const identity = { providerId: schedule.providerId, contentType: "live" as const, itemId: schedule.channelId };
    const folder = this.folder(schedule);
    let partial = schedule.started || Date.now() - Date.parse(schedule.startUtc) > CLOCK_CHECK_MS;
    try {
      await mkdir(folder, { recursive: true });
      const capture: Capture = {
        identity, signal, output: join(folder, "Recording.mkv"), end: Date.parse(schedule.endUtc),
        freeTuner: () => this.freeTuner(identity),
        progress: (status) => { if (this.active?.id === schedule.id) this.active.status = status; },
      };
      const result = await this.recorder.recordScheduled(capture);
      partial ||= result.partial;
    } catch { partial = true; }
    await this.exclusive(async (schedules) => {
      const current = schedules.find((entry) => entry.id === schedule.id);
      if (!current || (this.closed && current.status !== "cancelled")) return;
      const parts = await this.countParts(schedule);
      const status = current.status === "cancelled" ? "cancelled" : parts ? partial ? "partial" : "completed" : "failed";
      const updated: Schedule = { ...current, parts, status };
      const next = schedules.map((entry) => entry.id === updated.id ? updated : entry);
      // Keep the finished job from starting twice if a disk write fails.
      this.schedules = next;
      this.needsSave = true;
      await this.save(next);
    });
  }
}
