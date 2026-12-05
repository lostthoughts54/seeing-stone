import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IptvRecordingScheduleService } from "../src/main/services/iptvRecordingSchedule";
import type { IptvRecordingService } from "../src/main/services/iptvRecording";

const providerId = "11111111-1111-4111-8111-111111111111";
const schedule = (starts: number, ends: number) => ({
  providerId, channelId: "123", title: "Evening news", startUtc: new Date(starts).toISOString(), endUtc: new Date(ends).toISOString(),
});

describe("scheduled IPTV recording", () => {
  let directory: string;
  let services: IptvRecordingScheduleService[];
  const openFolder = vi.fn(async () => "");
  const freeTuner = vi.fn(async () => undefined);

  function service(recordScheduled: IptvRecordingService["recordScheduled"]): IptvRecordingScheduleService {
    const recorder = { assertAvailable: () => "mpv", recordScheduled };
    const instance = new IptvRecordingScheduleService(join(directory, "schedules.json"), join(directory, "recordings"), recorder,
      async () => "Fixture station", freeTuner, openFolder, vi.fn());
    services.push(instance);
    instance.start();
    return instance;
  }

  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "ss-recording-schedule-")); services = []; });
  afterEach(async () => {
    await Promise.all(services.map((instance) => instance.shutdown()));
    await rm(directory, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("persists schedules, rejects overlaps, and records at the scheduled time without a viewer", async () => {
    const record = vi.fn<IptvRecordingService["recordScheduled"]>(async (capture) => {
      await capture.freeTuner();
      await writeFile(capture.output, "recorded");
      return { partial: false };
    });
    const original = service(record);
    const start = Date.now() + 750;
    const upcoming = schedule(start, start + 60_000);
    await original.create(upcoming);
    await expect(original.create(upcoming)).rejects.toMatchObject({ code: "IPTV_RECORDING_OVERLAP" });
    const [entry] = await original.list();
    expect(entry).toMatchObject({ title: "Evening news", channelName: "Fixture station", status: "scheduled" });
    expect(record).not.toHaveBeenCalled();
    await original.shutdown();
    const reopened = service(record);
    await vi.waitFor(async () => expect(await reopened.list()).toEqual([expect.objectContaining({ id: entry.id, status: "completed", parts: 1 })]), { timeout: 3000 });
    expect(record).toHaveBeenCalledTimes(1);
    expect(freeTuner).toHaveBeenCalledWith({ providerId, itemId: "123", contentType: "live" });
    await reopened.showFolder(entry.id);
    expect(openFolder).toHaveBeenCalledWith(dirname(record.mock.calls[0][0].output));
  });

  it("resumes within the recording window after shutdown and keeps the captured parts", async () => {
    const first = service(async (capture) => {
      await writeFile(capture.output, "first portion");
      capture.progress("reconnecting");
      if (!capture.signal.aborted) await new Promise<void>((resolve) => capture.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { partial: true };
    });
    await first.create(schedule(Date.now(), Date.now() + 60_000));
    await vi.waitFor(async () => expect((await first.list())[0].status).toBe("reconnecting"));
    await first.shutdown();
    const reopened = service(async (capture) => {
      await writeFile(join(dirname(capture.output), "Recording - part 2.mkv"), "second portion");
      return { partial: false };
    });
    await vi.waitFor(async () => expect((await reopened.list())[0]).toMatchObject({ status: "partial", parts: 2 }));
  });

  it("cancels an active job and keeps already captured video", async () => {
    const instance = service(async (capture) => {
      await writeFile(capture.output, "captured part");
      capture.progress("recording");
      if (!capture.signal.aborted) await new Promise<void>((resolve) => capture.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { partial: true };
    });
    await instance.create(schedule(Date.now(), Date.now() + 60_000));
    await vi.waitFor(async () => expect((await instance.list())[0].status).toBe("recording"));
    const [entry] = await instance.list();
    await instance.cancel(entry.id);
    expect((await instance.list())[0]).toMatchObject({ status: "cancelled", parts: 1 });
  });
});
