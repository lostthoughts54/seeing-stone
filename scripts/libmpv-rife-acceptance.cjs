"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { resolve } = require("node:path");
const { app, BrowserWindow, ipcMain, powerSaveBlocker, screen } = require("electron");

const root = resolve(__dirname, "..");
const dev = resolve(root, ".runtime/rife-m1");
const runtime = resolve(dev, "libmpv");
const artifactRoot = resolve(root, "artifacts/rife-m1");
mkdirSync(artifactRoot, { recursive: true });
const runDirectory = mkdtempSync(resolve(artifactRoot, "run-"));
const option = (name, fallback) => process.argv.find(arg => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const baseline = process.argv.includes("--baseline");
const ordinary = process.argv.includes("--ordinary");
const stock = process.argv.includes("--stock");
const latency = process.argv.includes("--latency");
const images = process.argv.includes("--images");
const reference = process.argv.includes("--reference");
const decoderMode = option("decoder", "current");
const imageAt = Number(option("image-at", "2.4"));
const seconds = Number(option("seconds", "600"));
const outputHeight = Number(option("output", "1440"));
const caseParams = { 1080: [720, 30], 1440: [1080, 30], 2160: [1080, 30000] };
assert.ok(caseParams[outputHeight], "Choose --output=1080, 1440, or 2160.");
assert.ok(Number.isInteger(seconds) && seconds >= 3 && seconds <= 600);
assert.ok(Number.isFinite(imageAt) && imageAt >= 0 && imageAt <= 10);
assert.ok(!stock || baseline, "--stock requires --baseline.");
assert.ok(!reference || (baseline && !latency && seconds <= 7), "--reference calibrates display capture with a short 60 fps baseline.");
assert.ok(["current", "software", "auto-copy"].includes(decoderMode));
const [sourceHeight, fpsNum] = caseParams[outputHeight];
const outputWidth = outputHeight * 16 / 9;
const fixture = require(resolve(dev, "fixtures/manifest.json")).fixtures.find(item =>
  item.height === sourceHeight && item.fpsNum === fpsNum);
assert.ok(fixture, "Generate the acceptance fixtures first.");
const fps = fpsNum / fixture.fpsDen;
const targetFps = fps * (!baseline || reference ? 2 : 1);
const scale = outputHeight / sourceHeight;

app.setPath("userData", resolve(runDirectory, "profile"));
app.setPath("sessionData", resolve(runDirectory, "profile"));
app.commandLine.appendSwitch("disable-error-dialogs");
process.env.SEEING_STONE_RIFE_RUNTIME = runtime;
const dependencies = resolve(runtime, "vs-plugins/vsmlrt-cuda");
process.env.PATH = `${runtime};${dependencies};${process.env.PATH}`;

const { ElectronLibMpvBridge, LIBMPV_PRESENTER_IPC } = require(resolve(root, "dist/main/services/libMpvElectronBridge.js"));
const { LibMpvHost } = require(resolve(root, "dist/main/services/libMpvHost.js"));
const { libmpv } = require(resolve(root, "libmpv-runtime.json"));
const delay = ms => new Promise(done => setTimeout(done, ms));
const events = [];
const samples = [];
const report = { result: "running", outputWidth, outputHeight, sourceHeight, fps, targetFps, baseline, ordinary, stock, reference,
  decoderMode, seconds, runDirectory };
const save = () => writeFileSync(resolve(runDirectory, "result.json"), JSON.stringify({ ...report, samples, events }, null, 2));
save();

let host, window, producer, capture, server, displayWakeLock;
let rtxEnabled = false;
let fatalFilterError;
const diagnostics = {
  attach() { rtxEnabled = false; fatalFilterError = undefined; },
  detach() {},
  update(incoming) {
    for (const event of incoming) {
      if (event.text?.includes("NVIDIA RTX Super Resolution enabled")) rtxEnabled = true;
      if (/^(d3d11vpp|vapoursynth)(\/|$)/.test(event.prefix ?? "") &&
          ["error", "fatal"].includes(event.level) && event.text?.trim()) fatalFilterError ??= event.text;
      if (events.length < 500) events.push({ ms: performance.now(), ...event });
    }
  },
};

async function until(check, timeout, description) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (fatalFilterError) throw new Error(fatalFilterError);
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function tool(command, args, filename) {
  const child = spawn(command, args, { windowsHide: true });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const finished = new Promise(done => {
    child.on("error", error => { output += error.message; done(-1); });
    child.on("close", code => { writeFileSync(resolve(runDirectory, filename), output); done(code); });
  });
  return { child, finished };
}

async function collectImages(session) {
  producer.command(["set", "pause", "yes"]);
  await until(() => producer.getProperty("pause") === true, 2000, "pause for image proof");
  await delay(150);
  const presentCount = async () => (await session.query("seeing-stone-frame-stats")).presentedFrames;
  const seekPoint = Math.round(imageAt * fps) / fps;
  let before = await presentCount();
  producer.command(["seek", String(seekPoint), "absolute+exact"]);
  const position = () => producer.getProperty("time-pos");
  await until(async () => Math.abs(position() - seekPoint) < 1 / fps && producer.getProperty("seeking") === false &&
    await presentCount() > before, 8000, "first frame presented after the image proof seek");
  await delay(100);
  report.images = [];
  for (let index = 0; index < 4; index += 1) {
    const pts = position();
    const file = resolve(runDirectory, `frame-${index}.png`);
    writeFileSync(file, (await window.webContents.capturePage()).toPNG());
    report.images.push({ pts, file });
    if (index === 3) break;
    before = await presentCount();
    producer.command(["frame-step"]);
    await until(async () => position() > pts + 0.001 && await presentCount() > before, 5000, "next screenshot frame");
    await delay(100);
  }
}

async function collectLatency() {
  // Pace compressed source video access units at their declared PTS. Use the
  // actual write time for each unit so sender scheduling jitter is visible.
  // PTS is sampled at renderer acknowledgement, after the production presenter
  // imported the frame. This is ingress-to-presenter, before physical scanout.
  const bytes = readFileSync(fixture.paced);
  const sent = new Float64Array(fixture.packets.length);
  let playingStream = false;
  let sentThrough = -1;
  server = createServer(async (_request, response) => {
    response.writeHead(200, { "Content-Type": "video/mp2t" });
    const started = performance.now();
    const firstPts = fixture.packets[0].pts;
    for (let i = 0; i < fixture.packets.length && !response.destroyed; i += 1) {
      const packet = fixture.packets[i];
      const remaining = started + (packet.pts - firstPts) * 1000 - performance.now();
      if (remaining > 1) await delay(remaining);
      if (response.destroyed) break;
      sent[i] = performance.now();
      sentThrough = i;
      response.write(bytes.subarray(i === 0 ? 0 : packet.position, fixture.packets[i + 1]?.position ?? bytes.length));
    }
    response.end();
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  producer.command(["set", "cache", "no"]);
  producer.command(["set", "demuxer-lavf-analyzeduration", "0.2"]);
  producer.command(["loadfile", `http://127.0.0.1:${server.address().port}/paced.ts`, "replace"]);
  const timings = [];
  const eventName = LIBMPV_PRESENTER_IPC.presented;
  let lastPts = -1;
  const onFrame = event => {
    if (event.sender !== window.webContents || !playingStream) return;
    const pts = producer.getProperty("time-pos");
    if (!Number.isFinite(pts) || pts <= lastPts || pts < 5 || pts > 27) return;
    lastPts = pts;
    const absolutePts = pts + fixture.streamStart;
    let index = Math.min(sentThrough, Math.round((absolutePts - fixture.packets[0].pts) * fps));
    while (index > 0 && fixture.packets[index].pts > absolutePts + 0.002) index -= 1;
    if (index >= 0 && sent[index]) {
      const sourcePts = fixture.packets[index].pts;
      timings.push({ pts, sourcePts, originalTimestamp: Math.abs(absolutePts - sourcePts) < 0.003,
        milliseconds: performance.now() - sent[index] });
    }
  };
  ipcMain.on(eventName, onFrame);
  try {
    await until(() => sentThrough >= 0 && producer.getProperty("path")?.endsWith("/paced.ts"), 8000, "paced source");
    playingStream = true;
    await until(() => sentThrough >= fixture.packets.length - Math.round(5 * fps), 40000, "paced latency sample");
  } finally {
    ipcMain.off(eventName, onFrame);
  }
  report.latency = timings;
  report.latencyStream = { filteredFps: producer.getProperty("estimated-vf-fps"),
    output: producer.getProperty("video-out-params"), audioOutput: producer.getProperty("current-ao") };
  assert.ok(timings.filter(sample => sample.originalTimestamp).length >= 100,
    `Only ${timings.filter(sample => sample.originalTimestamp).length} original-timestamp latency samples`);
}

app.whenReady().then(async () => {
  const displays = screen.getAllDisplays().map(display => ({
    id: display.id, bounds: display.bounds, scale: display.scaleFactor, hz: display.displayFrequency,
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor),
  }));
  const display = displays.find(item => item.width >= outputWidth && item.height >= outputHeight && item.hz >= targetFps - 0.1)
    ?? displays.find(item => item.id === screen.getPrimaryDisplay().id);
  const physicalWidth = Math.min(outputWidth, display.width);
  const physicalHeight = Math.min(outputHeight, display.height, Math.round(physicalWidth * 9 / 16));
  report.display = { ...display, viewport: { width: Math.round(physicalHeight * 16 / 9), height: physicalHeight },
    outputMatchesDisplay: physicalHeight === outputHeight };
  report.displays = displays;
  const success = data => ({ ok: true, data });
  ipcMain.handle("updates:get-state", () => success({ status: "idle" }));
  ipcMain.handle("session:restore", () => success({ authenticated: false, persistence: "none", server: null, user: null }));
  ipcMain.handle("server:discover", () => success([]));
  ipcMain.handle("playback:set-viewport", () => success(null));
  ipcMain.handle("playback:get-rtx-video-preference", () => success({
    mode: ordinary ? "off" : "auto", status: rtxEnabled ? "enabled" : "waiting", scale,
  }));
  ipcMain.handle("playback:get-adapter-preference", () => success({ selected: "libmpv", active: "libmpv", libmpvAvailable: true }));
  window = new BrowserWindow({
    x: display.bounds.x, y: display.bounds.y, width: display.bounds.width, height: display.bounds.height,
    show: false, frame: false, backgroundColor: "#000000",
    webPreferences: { preload: resolve(root, "dist/preload/index.js"), contextIsolation: true,
      sandbox: true, backgroundThrottling: false },
  });
  const libraryDirectory = stock ? resolve(root, ".runtime/libmpv") : runtime;
  const bridge = new ElectronLibMpvBridge(window, ipcMain, resolve(libraryDirectory, libmpv.library.filename),
    resolve(libraryDirectory, libmpv.nativeAddon.filename), libmpv.clientApiVersion,
    { enabled: false, decoderMode, presentationMode: "shared-texture" }, diagnostics);
  // Permit 4K render-size testing on a smaller display. All texture allocation,
  // transfer, canvas presentation and release remain the production paths.
  bridge.desiredOutputSize = (fallback = false) => fallback
    ? { width: 1920, height: 1080 } : { width: outputWidth, height: outputHeight };
  host = new LibMpvHost({ available: true, reason: null, clientApiVersion: libmpv.clientApiVersion,
    renderApi: "opengl-angle" }, bridge);
  await host.initialize();
  await window.loadFile(resolve(root, "dist/renderer/index.html"));
  await window.webContents.executeJavaScript(`(() => {
    for (const id of ["loginView", "mainView", "playerFrameStatus"]) document.getElementById(id)?.classList.add("is-hidden");
    document.getElementById("playerView").classList.remove("is-hidden");
    const viewport = document.getElementById("playerViewport");
    document.body.appendChild(viewport);
    Object.assign(viewport.style, {
      width: "${report.display.viewport.width / display.scale}px", height: "${physicalHeight / display.scale}px",
      position: "fixed", top: "50%", left: "50%", zIndex: "100000", transform: "translate(-50%, -50%)",
    });
  })()`);
  window.setFullScreen(true);
  window.show();
  window.focus();
  displayWakeLock = powerSaveBlocker.start("prevent-display-sleep");
  bridge.updateViewport({ width: outputWidth, height: outputHeight, visible: true, revision: 1, deviceScaleFactor: 1 });
  const session = await host.open({ location: reference ? fixture.reference : fixture.sustained, initialPaused: true }, 0);
  producer = bridge.producer;
  const chain = [];
  if (!baseline) {
    const script = resolve(root, "scripts/libmpv-rife-m1.vpy").replaceAll("\\", "/");
    chain.push(`@rife:vapoursynth=file=%${Buffer.byteLength(script)}%${script}:buffered-frames=4:concurrent-frames=2:user-data=${fpsNum}/${fixture.fpsDen}`);
  }
  if (!ordinary) chain.push(`@rtx:d3d11vpp=scaling-mode=nvidia:scale=${scale}`);
  if (chain.length) producer.command(["vf", "set", chain.join(",")]);
  producer.command(["set", "volume", "5"]);
  await session.command({ kind: "play" });
  await until(() => {
    const params = producer.getProperty("video-out-params");
    const filtered = producer.getProperty("estimated-vf-fps");
    return (ordinary || rtxEnabled) && params?.w === (ordinary ? fixture.width : outputWidth) &&
      params?.h === (ordinary ? fixture.height : outputHeight) && Math.abs(filtered - targetFps) < 0.5;
  }, 20000, "driver-confirmed RTX, output dimensions and filtered cadence");
  report.filters = producer.getProperty("vf");
  report.input = producer.getProperty("video-params");
  report.filteredOutput = producer.getProperty("video-out-params");
  report.audioDevice = producer.getProperty("audio-device");
  report.audioOutput = producer.getProperty("current-ao");
  report.hwdec = producer.getProperty("hwdec-current");
  report.rtxEnabled = rtxEnabled;
  if (latency) {
    await collectLatency();
  } else {
    await delay(3000);
    save();
    const gpuPid = app.getAppMetrics().find(process => process.type === "GPU")?.pid;
    if (process.argv.includes("--presentmon")) {
      assert.ok(gpuPid, "PresentMon needs the Electron GPU process ID.");
      capture = tool(resolve(dev, "downloads/PresentMon-2.3.1-x64.exe"),
        ["--process_id", String(gpuPid), "--session_name", `SeeingStoneRife${process.pid}`, "--timed", String(seconds),
          "--terminate_after_timed", "--date_time", "--v1_metrics", "--no_console_stats",
          "--output_file", resolve(runDirectory, "display.csv")], "presentmon.txt");
      report.displayMeasurement = "PresentMon";
    } else if (!process.argv.includes("--no-monitor")) {
      const center = screen.dipToScreenPoint({ x: display.bounds.x + Math.floor(display.bounds.width / 2),
        y: display.bounds.y + Math.floor(display.bounds.height / 2) });
      capture = tool(resolve(dev, "monitor-capture.exe"),
        [String(center.x), String(center.y), String(seconds)], "display.csv");
      report.displayMeasurement = "Windows Graphics Capture";
    }
    const memory = tool("nvidia-smi", ["--query-gpu=timestamp,name,driver_version,memory.total,memory.used,utilization.gpu",
      "--format=csv,noheader,nounits", "-l", "1"], "gpu.csv");
    const started = performance.now();
    let checkpoint = 30_000;
    try {
      do {
        if (fatalFilterError) throw new Error(fatalFilterError);
        const stats = await session.query("seeing-stone-frame-stats");
        samples.push({ ms: performance.now() - started, utc: new Date().toISOString(), focused: window.isFocused(),
          videoPts: producer.getProperty("time-pos"), audioPts: producer.getProperty("audio-pts"),
          avSync: producer.getProperty("avsync"), filteredFps: producer.getProperty("estimated-vf-fps"),
          ...stats });
        if (samples.at(-1).ms >= checkpoint) {
          save();
          checkpoint += 30_000;
        }
        await delay(250);
      } while (performance.now() - started < seconds * 1000 + 250);
    } finally {
      memory.child.kill();
      await memory.finished;
    }
    report.displayCaptureExit = capture ? await capture.finished : null;
    if (images) await collectImages(session);
  }
  report.result = "recorded";
}).catch(error => {
  report.result = "failed";
  report.error = error.stack;
  if (producer) {
    report.filters = producer.getProperty("vf");
    report.filteredOutput = producer.getProperty("video-out-params");
  }
}).finally(async () => {
  save();
  console.log(JSON.stringify({ ...report, latency: report.latency?.length, samples: samples.length }));
  capture?.child.kill();
  server?.closeAllConnections();
  server?.close();
  await host?.destroy();
  if (window && !window.isDestroyed()) window.destroy();
  if (displayWakeLock !== undefined) powerSaveBlocker.stop(displayWakeLock);
  app.exit(report.result === "failed" ? 1 : 0);
});
