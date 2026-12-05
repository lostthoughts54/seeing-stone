"use strict";

const { existsSync, readFileSync } = require("node:fs");
const { resolve } = require("node:path");

function percentile(values, p) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
}

function readRows(directory, file) {
  const path = resolve(directory, file);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split(/\r?\n/) : [];
}

function summarize(directory) {
  const run = JSON.parse(readFileSync(resolve(directory, "result.json"), "utf8"));
  const { samples } = run;
  const row = { directory, result: run.result, error: run.error, mode: run.baseline ? "baseline" : "RIFE",
    rtxEnabled: run.rtxEnabled, sourceHeight: run.sourceHeight, outputHeight: run.outputHeight,
    targetFps: run.targetFps, decoder: run.hwdec, output: run.filteredOutput && [run.filteredOutput.w, run.filteredOutput.h],
    physicalSize: run.display?.outputMatchesDisplay, capture: run.displayMeasurement };
  if (run.latency) {
    const timings = run.latency.filter(sample => sample.originalTimestamp && Number.isFinite(sample.milliseconds));
    const values = timings.map(sample => sample.milliseconds);
    row.latency = { samples: values.length, medianMs: percentile(values, 0.5), p95Ms: percentile(values, 0.95),
      maxMs: values.length ? Math.max(...values) : null,
      earliest: timings[0], latest: timings.at(-1) };
  }
  if (samples.length < 2) return row;
  const start = samples[0], end = samples.at(-1);
  const seconds = (end.ms - start.ms) / 1000;
  const delivered = end.presentedFrames - start.presentedFrames;
  const hasAudio = sample => Number.isFinite(sample.audioPts) && Number.isFinite(sample.avSync);
  const sync = samples.filter(hasAudio);
  let violationStart = null;
  let sustainedAudioViolation = false;
  for (const sample of samples) {
    violationStart = hasAudio(sample) && Math.abs(sample.avSync) > 0.08
      ? (violationStart ?? sample.ms) : null;
    if (violationStart !== null && sample.ms - violationStart >= 1000) sustainedAudioViolation = true;
  }
  const gpu = readRows(directory, "gpu.csv").map(line => Number(line.split(",")[4])).filter(Number.isFinite);
  Object.assign(row, { seconds, submittedFps: delivered / seconds, nativeRenderFps: (end.renderedFrames - start.renderedFrames) / seconds,
    missedSubmissionFraction: Math.max(0, 1 - delivered / (run.targetFps * seconds)),
    mpvAndNativeDrops: end.droppedFrames - start.droppedFrames,
    filteredFpsMedian: percentile(samples.map(sample => sample.filteredFps).filter(Number.isFinite), 0.5),
    videoTimelineSeconds: end.videoPts - start.videoPts, audioSamples: sync.length,
    audioUnavailableSamples: samples.length - sync.length,
    avSyncAbsP95Ms: percentile(sync.map(sample => Math.abs(sample.avSync) * 1000), 0.95),
    avSyncAbsMaxMs: sync.length ? Math.max(...sync.map(sample => Math.abs(sample.avSync) * 1000)) : null,
    avSyncEndMs: hasAudio(end) ? end.avSync * 1000 : null, sustainedAudioViolation,
    foreground: samples.every(sample => sample.focused), peakVramMiB: gpu.length ? Math.max(...gpu) : null,
    lastMinuteVramRangeMiB: gpu.length ? [Math.min(...gpu.slice(-60)), Math.max(...gpu.slice(-60))] : null,
    finalVramMiB: gpu.at(-1) });
  if (run.displayCaptureExit === 0 && run.displayMeasurement === "Windows Graphics Capture") {
    const frames = readRows(directory, "display.csv").slice(1).map(line => {
      const [time, hash] = line.split(",");
      return { time: Number(time), hash };
    }).filter(frame => Number.isFinite(frame.time) && /^[0-9a-f]{16}$/.test(frame.hash));
    const changed = frames.filter((frame, index) => index === 0 || frame.hash !== frames[index - 1].hash);
    row.monitorChanges = changed.length;
    row.monitorChangesPerSecond = changed.length / run.seconds;
    row.observedMonitorDeficitFraction = Math.max(0, 1 - changed.length / (run.targetFps * run.seconds));
    row.monitorIntervalP95Ms = percentile(changed.slice(1).map((frame, i) => frame.time - changed[i].time), 0.95);
  }
  return row;
}

const directories = process.argv.slice(2);
if (!directories.length) throw new Error("Pass one or more artifacts/rife-m1/run-* directories.");
console.log(JSON.stringify(directories.map(summarize), null, 2));
