import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  sportsDaySchema, sportsEventSchema, sportsFeedKeySchema, sportsGuideUrlSchema, sportsLeagueSchema, sportsLocalDay,
  sportsRefreshIntervalSchema, sportsTimeZoneSchema, sportsUpcomingDays, type SportsEvent, type SportsLeague, type SportsScheduleRequest,
  type SportsScheduleSettings, type SportsScheduleState,
} from "../../shared/sports";
import { AppError } from "./errors";
import type { SessionProtector } from "./secureSession";
import { SportsFeedRateLimit, type SportsScheduleProvider } from "./sportsScheduleProvider";
import { SportsGuideProvider } from "./sportsGuideProvider";

const storageLimit = 2 * 1024 * 1024;
const minute = 60_000;
const guideRefreshMs = 12 * 60 * minute;
const leagues: SportsLeague[] = ["ncaaf", "nfl"];
const sliceSchema = z.object({
  day: sportsDaySchema, league: sportsLeagueSchema,
  fetchedAt: z.number().int().nonnegative(), partial: z.boolean(), events: z.array(sportsEventSchema).max(400),
}).strict();
const storedApiSchema = z.object({
  version: z.literal(1), key: sportsFeedKeySchema, refreshMinutes: sportsRefreshIntervalSchema,
  timeZone: sportsTimeZoneSchema, slices: z.array(sliceSchema).max(6),
}).strict();
const storedGuideSchema = z.object({
  version: z.literal(2), url: sportsGuideUrlSchema, checkedAt: z.number().int().nonnegative(), failed: z.boolean(),
  compressedXml: z.string().max(1_333_336), events: z.array(sportsEventSchema).max(400),
}).strict();
const storedSchema = z.discriminatedUnion("version", [storedApiSchema, storedGuideSchema]);
type StoredSchedule = z.infer<typeof storedSchema>;
type StoredApi = z.infer<typeof storedApiSchema>;
type StoredGuide = z.infer<typeof storedGuideSchema>;
type ScheduleSlice = z.infer<typeof sliceSchema>;
type DayLeague = Pick<ScheduleSlice, "day" | "league">;

export class SportsScheduleStore {
  private readonly path: string;

  constructor(private readonly directory: string, private readonly protector: SessionProtector) {
    this.path = join(directory, "sports-schedule.safe");
  }

  async read(): Promise<StoredSchedule | null> {
    try {
      if ((await stat(this.path)).size > storageLimit || !await this.protector.isAvailable()) throw new Error();
      const stored = await this.protector.decrypt(await readFile(this.path));
      const value = storedSchema.parse(JSON.parse(stored.result));
      if (stored.shouldReEncrypt) await this.write(value);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new AppError("SPORTS_FEED_STORAGE", "The saved sports feed could not be opened. Reconnect the feed to replace it.", 503);
    }
  }

  async write(value: StoredSchedule): Promise<void> {
    const temporary = `${this.path}.tmp`;
    try {
      const contents = JSON.stringify(storedSchema.parse(value));
      if (Buffer.byteLength(contents, "utf8") > storageLimit || !await this.protector.isAvailable()) throw new Error();
      const encrypted = await this.protector.encrypt(contents);
      if (encrypted.byteLength > storageLimit) throw new Error();
      await mkdir(this.directory, { recursive: true });
      await writeFile(temporary, encrypted, { mode: 0o600 });
      await rename(temporary, this.path);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new AppError("SPORTS_FEED_STORAGE", "The sports schedule settings could not be saved securely.", 503);
    }
  }

  async remove(): Promise<void> {
    try { await rm(this.path, { force: true }); } catch {
      throw new AppError("SPORTS_FEED_STORAGE", "The saved sports feed could not be removed.", 503);
    }
  }
}

export class SportsScheduleService {
  private current: StoredSchedule | null | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private retryAt = 0;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private lastGuideAttempt = Number.NEGATIVE_INFINITY;
  private message: string | undefined;

  constructor(private readonly provider: SportsScheduleProvider,
    private readonly store: Pick<SportsScheduleStore, "read" | "write" | "remove">,
    private readonly clock = Date.now,
    private readonly guide: Pick<SportsGuideProvider, "fetchGuide"> = new SportsGuideProvider()) {}

  state(input: SportsScheduleRequest): Promise<SportsScheduleState> {
    return this.exclusive(async () => {
      const now = this.clock();
      const days = sportsUpcomingDays(now, input.timeZone);
      const current = await this.load();
      if (!current) return { configured: false, source: "none", refreshMinutes: 15, days, events: [], coverage: "empty", stale: false };
      if (current.version === 2) return this.guideState(current, input, days, now);

      const targets = days.flatMap(day => leagues.map(league => ({ day, league })));
      const selected = new Map(current.timeZone === input.timeZone
        ? current.slices.filter(slice => days.includes(slice.day)).map(slice => [sliceKey(slice), slice]) : []);
      const forced = input.mode === "refresh" && now - this.lastAttempt >= minute;
      const pending = targets.filter(target => {
        const previous = selected.get(sliceKey(target));
        return forced || !previous || expired(previous, current.refreshMinutes, now);
      });
      if (input.mode !== "cache" && pending.length && now >= this.retryAt) await this.refresh(current, input.timeZone, pending, selected);

      const snapshots = [...selected.values()].sort((left, right) => left.fetchedAt - right.fetchedAt);
      const events = new Map<string, SportsEvent>();
      for (const snapshot of snapshots) for (const event of snapshot.events) events.set(event.id, event);
      return {
        configured: true, source: "api", refreshMinutes: current.refreshMinutes, days,
        events: [...events.values()].sort((left, right) => left.startUtc.localeCompare(right.startUtc) || left.id.localeCompare(right.id)),
        coverage: !snapshots.length ? "empty" : snapshots.length === targets.length && snapshots.every(slice => !slice.partial) ? "complete" : "partial",
        stale: snapshots.some(slice => expired(slice, current.refreshMinutes, now)), message: this.message,
      };
    });
  }

  update(input: SportsScheduleSettings): Promise<void> {
    return this.exclusive(async () => {
      if (input.action === "disconnect") {
        await this.store.remove();
        this.current = null;
      } else if (input.action === "interval") {
        const current = await this.load();
        if (current?.version !== 1) throw new AppError("SPORTS_FEED_DISABLED", "Connect an API key to change its refresh interval.", 409);
        const next = { ...current, refreshMinutes: input.minutes };
        await this.store.write(next);
        this.current = next;
        return;
      } else if (input.action === "connect-guide") {
        const current = await this.load().catch(() => null);
        if (current?.version === 2) {
          const next = { ...current, url: input.url };
          await this.store.write(next);
          this.current = next;
          return;
        }
        const now = this.clock();
        if (now - this.lastGuideAttempt < guideRefreshMs) {
          throw new AppError("SPORTS_GUIDE_REFRESH_LIMIT", "EPGTalk was checked recently. Try again after the next 12-hour refresh window.", 429);
        }
        this.lastGuideAttempt = now;
        const snapshot = await this.guide.fetchGuide(input.url);
        const next: StoredGuide = { version: 2, url: input.url, checkedAt: now, failed: false, ...snapshot };
        await this.store.write(next);
        this.current = next;
      } else {
        // Test one request before replacing working credentials. The response
        // also seeds the cache so opening the Hub needn't repeat the call.
        const [day] = sportsUpcomingDays(this.clock(), input.timeZone);
        const result = await this.provider.fetchDay(input.key, "nfl", day, input.timeZone);
        const next: StoredApi = {
          version: 1, key: input.key, refreshMinutes: this.current?.version === 1 ? this.current.refreshMinutes : 15, timeZone: input.timeZone,
          slices: [{ day, league: "nfl", fetchedAt: this.clock(), events: result.events, partial: result.partial }],
        };
        await this.store.write(next);
        this.current = next;
      }
      this.retryAt = 0;
      this.lastAttempt = Number.NEGATIVE_INFINITY;
      this.message = undefined;
    });
  }

  private async guideState(current: StoredGuide, input: SportsScheduleRequest, days: string[], now: number): Promise<SportsScheduleState> {
    let guide = current;
    if (input.mode !== "cache" && now - Math.max(current.checkedAt, this.lastGuideAttempt) >= guideRefreshMs) {
      this.lastGuideAttempt = now;
      try {
        // Store the attempted refresh first so a restart also respects the limit.
        const attempted = { ...current, checkedAt: now, failed: true };
        await this.store.write(attempted);
        this.current = guide = attempted;
        const snapshot = await this.guide.fetchGuide(current.url);
        const next = { ...attempted, ...snapshot, failed: false };
        await this.store.write(next);
        this.current = guide = next;
        this.message = undefined;
      } catch (error) {
        this.message = error instanceof AppError ? error.message : "EPGTalk could not be refreshed.";
      }
    }
    const events = guide.events.filter(event => days.includes(sportsLocalDay(Date.parse(event.startUtc), input.timeZone)))
      .sort((left, right) => left.startUtc.localeCompare(right.startUtc) || left.id.localeCompare(right.id));
    return {
      configured: true, source: "guide", refreshMinutes: 15, days, events, coverage: "partial",
      stale: guide.failed || now - guide.checkedAt >= guideRefreshMs, message: this.message,
    };
  }

  private async refresh(current: StoredApi, timeZone: string, pending: DayLeague[], selected: Map<string, ScheduleSlice>): Promise<void> {
    this.lastAttempt = this.clock();
    this.message = undefined;
    let changed = false;
    for (let position = 0; position < pending.length; position += 2) {
      const batch = pending.slice(position, position + 2);
      const results = await Promise.allSettled(batch.map(target => this.provider.fetchDay(current.key, target.league, target.day, timeZone)));
      let stop = false;
      for (const [index, result] of results.entries()) {
        const target = batch[index];
        const key = sliceKey(target);
        const previous = selected.get(key);
        if (result.status === "fulfilled") {
          const { events, partial, removedIds } = result.value;
          const priorEvents = (previous?.events ?? []).filter(event => !removedIds.includes(event.id));
          // Retain prior rows on visibly truncated or malformed days. A
          // successful empty day stays empty once the feed has served it twice.
          if (!events.length && priorEvents.length && previous && !previous.partial) {
            selected.set(key, { ...previous, partial: true, events: priorEvents });
          } else if (partial && previous) {
            const merged = new Map(priorEvents.map(event => [event.id, event]));
            for (const event of events) merged.set(event.id, event);
            selected.set(key, { ...previous, partial: true, events: [...merged.values()].slice(0, 400) });
          } else {
            selected.set(key, { ...target, fetchedAt: this.clock(), events, partial });
          }
          changed = true;
        } else {
          const error = result.reason;
          if (error instanceof SportsFeedRateLimit) {
            this.retryAt = Math.max(this.retryAt, this.clock() + error.retryMs);
            stop = true;
          } else if (error instanceof AppError && (error.status === 401 || error.status === 403)) {
            this.retryAt = Math.max(this.retryAt, this.clock() + current.refreshMinutes * minute);
            stop = true;
          } else {
            this.retryAt = Math.max(this.retryAt, this.clock() + minute);
          }
          if (stop || !this.message) this.message = error instanceof AppError ? error.message : "Some games could not be refreshed.";
        }
      }
      if (stop) break;
    }
    if (changed) {
      const next = { ...current, timeZone, slices: [...selected.values()] };
      this.current = next;
      await this.store.write(next).catch(() => { this.message ??= "Games are available for this session. The schedule cache could not be saved."; });
    }
  }

  private async load(): Promise<StoredSchedule | null> {
    if (this.current === undefined) {
      this.current = await this.store.read();
      if (this.current?.version === 2) this.lastGuideAttempt = this.current.checkedAt;
    }
    return this.current;
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

function sliceKey(target: DayLeague): string { return `${target.day}:${target.league}`; }
function expired(slice: ScheduleSlice, minutes: number, now: number): boolean {
  return now >= slice.fetchedAt + minutes * minute;
}
