"use strict";

const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } = require("node:fs");
const { join, relative, resolve } = require("node:path");
const { app, BrowserWindow, ipcMain, screen } = require("electron");
const { createServer } = require("node:http");
app.commandLine.appendSwitch("disable-error-dialogs");

const root = resolve(__dirname, "..");
const artifactRoot = resolve(root, "artifacts", "product-polish");
mkdirSync(artifactRoot, { recursive: true });
const runDirectory = mkdtempSync(join(artifactRoot, "native-transport-"));
const profileDirectory = join(runDirectory, "profile");
mkdirSync(profileDirectory, { recursive: true });
app.setPath("userData", profileDirectory);
app.setPath("sessionData", profileDirectory);
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
const resourcesArgument = process.argv.find((argument) => argument.startsWith("--resources="));
const resourcesRoot = resourcesArgument
  ? resolve(resourcesArgument.slice("--resources=".length))
  : null;
const cpuReadback = process.argv.includes("--cpu-readback");
const stress = process.argv.includes("--stress");
const rtx1440 = process.argv.includes("--rtx-1440");
const rtx = process.argv.includes("--rtx") || rtx1440;
const startPaused = process.argv.includes("--start-paused");
const httpSource = process.argv.includes("--http-source");
const httpSubtitle = process.argv.includes("--http-subtitle");
const resizeOutput = process.argv.includes("--resize-output");
const fixtureArgument = process.argv.find((argument) => argument.startsWith("--fixture="));
const fixturePath = fixtureArgument ? resolve(fixtureArgument.slice("--fixture=".length))
  : resolve(root, "assets", "fixtures", "libmpv-h264-gate.mp4");
const performanceArgument = process.argv.find((argument) => argument.startsWith("--performance-seconds="));
const performanceSeconds = performanceArgument ? Number(performanceArgument.split("=")[1]) : 0;
assert.ok(Number.isFinite(performanceSeconds) && performanceSeconds >= 0 && performanceSeconds <= 300);
const require4kDisplay = process.argv.includes("--require-4k-display");
let outputResizes = [];
let performanceResult = null;
let gpuDevices = [];
const diagnosticLogPath = resolve(runDirectory, cpuReadback
  ? "libmpv-cpu-readback-smoke.ndjson"
  : "libmpv-shared-texture-smoke.ndjson");
const codeRoot = resourcesRoot ? resolve(resourcesRoot, "app.asar", "dist") : resolve(root, "dist");
const { LibMpvHost } = require(resolve(codeRoot, "main", "services", "libMpvHost.js"));
const { ElectronLibMpvBridge } = require(resolve(codeRoot, "main", "services", "libMpvElectronBridge.js"));
const { RtxVideoService } = require(resolve(codeRoot, "main", "services", "rtxVideo.js"));
const rtxVideo = new RtxVideoService(profileDirectory);
const { PlaybackProxy } = require(resolve(codeRoot, "main", "services", "playbackProxy.js"));
const manifest = require(resourcesRoot
  ? resolve(resourcesRoot, "libmpv", "runtime-manifest.json")
  : resolve(root, "libmpv-runtime.json"));
const libmpvRoot = resourcesRoot
  ? resolve(resourcesRoot, "libmpv")
  : resolve(root, ".runtime", "libmpv");

let window = null;
let host = null;
let bridge = null;
let discoveryRequests = 0;
let testDisplay = null;
let fixtureServer = null;
let subtitleProxy = null;

function writeResult(result) {
  const report = {
    ...result,
    hiddenWindow: !stress,
    isolatedProfile: true,
    fixture: relative(root, fixturePath).split("\\").join("/"),
    fullscreenTested: stress,
    testDisplay: testDisplay ? { id: testDisplay.id, bounds: testDisplay.bounds } : null,
    artifactDirectory: relative(root, runDirectory).split("\\").join("/"),
    gpuDevices,
  };
  writeFileSync(join(runDirectory, "result.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

async function waitFor(predicate, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function shutdown() {
  await host?.destroy().catch(() => undefined);
  host = null;
  bridge = null;
  await subtitleProxy?.close(); subtitleProxy = null;
  if (window && !window.isDestroyed()) window.destroy();
  window = null;
  fixtureServer?.closeAllConnections();
  if (fixtureServer) await new Promise(resolveClose => fixtureServer.close(resolveClose));
  fixtureServer = null;
}

async function revealFixtureViewport() {
  const available = await window.webContents.executeJavaScript(`(() => {
    document.getElementById("loginView")?.classList.add("is-hidden");
    document.getElementById("mainView")?.classList.add("is-hidden");
    document.getElementById("playerView")?.classList.remove("is-hidden");
    document.getElementById("playerFrameStatus")?.classList.add("is-hidden");
    return Boolean(document.getElementById("playerViewport"));
  })()`);
  assert.ok(available, "The fixture player viewport is unavailable.");
  assert.equal(window.isVisible(), false, "The isolated smoke window must remain hidden.");
}

app.whenReady().then(async () => {
  const gpuInfo = await app.getGPUInfo("basic");
  gpuDevices = (gpuInfo.gpuDevice || []).map(device => ({ vendorId: device.vendorId, deviceId: device.deviceId,
    active: device.active, name: device.deviceString }));
  await rtxVideo.initialize();
  ipcMain.handle("updates:get-state", () => ({ ok: true, data: { status: "idle" } }));
  ipcMain.handle("playback:get-rtx-video-preference", () => ({ ok: true, data: rtxVideo.get() }));
  ipcMain.handle("playback:set-rtx-video-preference", async (_event, input) => ({ ok: true, data: await rtxVideo.setMode(input.mode) }));
  if (stress) {
    testDisplay = screen.getAllDisplays().find(display => display.id !== screen.getPrimaryDisplay().id);
    assert.ok(testDisplay, "Fullscreen stress tests require a second monitor to avoid covering the active player.");
  }
  const success = (data) => ({ ok: true, data });
  ipcMain.handle("playback:get-adapter-preference", () => success({
    selected: "libmpv",
    launchSelection: "libmpv",
    active: "libmpv",
    embeddedAvailable: true,
    libmpvAvailable: true,
    fallbackActive: false,
    fallbackFrom: null,
    fallbackReason: null,
    restartRequired: false,
  }));
  ipcMain.handle("session:restore", () => success({
    authenticated: false,
    persistence: "none",
    server: null,
    user: null,
  }));
  ipcMain.handle("server:discover", () => { discoveryRequests += 1; return success([]); });
  ipcMain.handle("playback:set-viewport", () => success(null));
  window = new BrowserWindow({
    ...(testDisplay ? { x: testDisplay.bounds.x + 64, y: testDisplay.bounds.y + 64 } : {}),
    width: 1120,
    height: 780,
    show: false,
    focusable: false,
    backgroundColor: "#020207",
    webPreferences: {
      preload: resolve(codeRoot, "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  bridge = new ElectronLibMpvBridge(
    window,
    ipcMain,
    resolve(libmpvRoot, manifest.libmpv.library.filename),
    resolve(libmpvRoot, manifest.libmpv.nativeAddon.filename),
    manifest.libmpv.clientApiVersion,
    {
      enabled: true,
      decoderMode: "current",
      requestedDecoderMode: "current",
      hwdec: "auto-safe",
      presentationMode: cpuReadback ? "cpu-readback" : "shared-texture",
      logFilePath: diagnosticLogPath,
      unsupportedReason: null,
    },
    rtx ? rtxVideo : undefined,
  );
  host = new LibMpvHost({ available: true, reason: null, clientApiVersion: manifest.libmpv.clientApiVersion, renderApi: "opengl-angle" }, bridge);
  await host.initialize();
  await window.loadFile(resolve(codeRoot, "renderer", "index.html"));
  await waitFor(() => discoveryRequests >= 1, 3000, "isolated renderer initialization");
  await revealFixtureViewport();
  bridge.updateViewport({ width: rtx1440 ? 2560 : 960, height: rtx1440 ? 1440 : 540,
    visible: true, revision: 1, deviceScaleFactor: window.webContents.getZoomFactor() });
  let location = fixturePath;
  let subtitleLocation = null;
  if (httpSource || httpSubtitle) {
    const bytes = readFileSync(location);
    fixtureServer = createServer((request, response) => {
      if (request.url === "/subtitle.srt") {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("1\n00:00:00,000 --> 00:00:03,000\nWatch-party subtitle test\n");
        return;
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(bytes.length - 1, Number(range[2])) : bytes.length - 1;
      response.writeHead(range ? 206 : 200, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": end - start + 1,
        ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}) });
      response.end(request.method === "HEAD" ? undefined : bytes.subarray(start, end + 1));
    });
    await new Promise(resolveListen => fixtureServer.listen(0, "127.0.0.1", resolveListen));
    const origin = `http://127.0.0.1:${fixtureServer.address().port}`;
    if (httpSource) location = `${origin}/fixture.mp4`;
    subtitleLocation = `${origin}/subtitle.srt`;
  }
  const session = await host.open({ location, initialPaused: startPaused }, 0);
  if (startPaused) assert.equal(await session.query("pause"), true, "Watch-party startup must remain paused until ready.");
  if (httpSubtitle) {
    subtitleProxy = new PlaybackProxy({ fetchExternalSubtitle: async () => fetch(subtitleLocation) });
    const targets = await subtitleProxy.open({ playbackId: "fixture", source: "local", mediaUrl: location,
      externalSubtitles: [{ streamIndex: 4, format: "srt", title: "Test", language: "en", isDefault: true, isForced: false }] }, { materializeSubtitles: true });
    assert.ok(!targets.subtitles[0].url.startsWith("http"), "Native subtitles must load from prepared files.");
    await session.command({ kind: "add-subtitle", location: targets.subtitles[0].url, select: true, title: "Test", language: "en" });
    const subtitleTracks = await session.query("track-list");
    assert.ok(subtitleTracks.some(track => track.type === "sub" && track.external), "The native player did not load the prepared subtitle.");
  }
  if (stress || rtx || resizeOutput || performanceSeconds) bridge.producer.command(["set", "loop-file", "inf"]);
  if (resizeOutput) {
    await session.command({ kind: "pause" });
    const position = Number(await session.query("time-pos"));
    const { libMpvOutputSize } = require(resolve(codeRoot, "main", "services", "libMpvOutputSize.js"));
    const display = screen.getDisplayMatching(window.getBounds());
    for (const [index, size] of [[1920, 1080], [2560, 1440], [3840, 2160], [960, 540]].entries()) {
      const viewport = { width: size[0], height: size[1], visible: true, revision: index + 2, deviceScaleFactor: 1 };
      const expected = libMpvOutputSize(viewport, { width: Math.round(display.bounds.width * display.scaleFactor),
        height: Math.round(display.bounds.height * display.scaleFactor) }, cpuReadback);
      bridge.updateViewport(viewport);
      await waitFor(async () => {
        const stats = await session.query("seeing-stone-frame-stats");
        return stats.width === expected.width && stats.height === expected.height && !bridge.resizing;
      }, 7500, `native output resize ${size.join("x")}`);
      assert.equal(await session.query("pause"), true, "Resizing resumed paused playback.");
      assert.ok(Math.abs(Number(await session.query("time-pos")) - position) < 0.1, "Resizing sought playback.");
      outputResizes.push(expected);
    }
    await session.command({ kind: "play" });
  }
  if (performanceSeconds) {
    const display = screen.getDisplayMatching(window.getBounds());
    const physical = { width: Math.round(display.bounds.width * display.scaleFactor), height: Math.round(display.bounds.height * display.scaleFactor) };
    if (require4kDisplay) assert.ok(physical.width >= 3840 && physical.height >= 2160, "A physical 4K display is required for certification.");
    bridge.updateViewport({ width: physical.width, height: physical.height, deviceScaleFactor: 1, visible: true, revision: 100 });
    await delay(2500);
    const before = await session.query("seeing-stone-frame-stats");
    const fps = Number(await session.query("container-fps"));
    const droppedBefore = Number(await session.query("decoder-frame-drop-count")) || 0;
    let maxAvSync = 0;
    let avSyncViolationStarted = null;
    let sustainedAvSync = false;
    const started = performance.now();
    while (performance.now() - started < performanceSeconds * 1000) {
      const avSync = await session.query("avsync");
      if (typeof avSync === "number") maxAvSync = Math.max(maxAvSync, Math.abs(avSync));
      if (typeof avSync === "number" && Math.abs(avSync) > 0.08) {
        avSyncViolationStarted ??= performance.now();
        if (performance.now() - avSyncViolationStarted >= 1000) sustainedAvSync = true;
      } else avSyncViolationStarted = null;
      await delay(250);
    }
    const elapsed = (performance.now() - started) / 1000;
    const after = await session.query("seeing-stone-frame-stats");
    const presented = after.presentedFrames - before.presentedFrames;
    const missedFraction = Math.max(0, 1 - presented / (fps * elapsed));
    performanceResult = { seconds: elapsed, sourceFps: fps, presentedFrames: presented,
      measuredFps: presented / elapsed, missedFraction, maxAvSyncSeconds: maxAvSync,
      decoderDroppedFrames: (Number(await session.query("decoder-frame-drop-count")) || 0) - droppedBefore,
      activeDecoder: await session.query("hwdec-current"), outputWidth: after.width, outputHeight: after.height,
      physical4kDisplay: physical.width >= 3840 && physical.height >= 2160,
      sustainedAvSync, passed: missedFraction < 0.01 && !sustainedAvSync };
    writeFileSync(join(runDirectory, "performance.json"), JSON.stringify(performanceResult, null, 2));
    assert.ok(performanceResult.passed, `Presentation performance gate failed: ${JSON.stringify(performanceResult)}`);
  }
  if (rtx) {
    await waitFor(() => rtxVideo.get().status === "enabled", 7000, "NVIDIA RTX driver extension confirmation");
    const input = await session.query("video-params");
    const output = await session.query("video-out-params");
    assert.ok(Math.abs(output.w - input.w * rtxVideo.get().scale) <= 2, "RTX filter must enlarge actual decoded frames.");
    assert.ok(Math.abs(output.h - input.h * rtxVideo.get().scale) <= 2);
    if (rtx1440) assert.ok(output.w > input.w && output.w <= 2560 && output.h <= 1440, "RTX exceeded the 1440p output area.");
    await window.webContents.executeJavaScript(`document.getElementById("playerSettingsButton").click()`);
    await waitFor(async () => (await window.webContents.executeJavaScript(`document.getElementById("playerRtxVideoStatus").textContent`)).includes("enabled"), 4000, "RTX settings status");
    await window.webContents.executeJavaScript(`document.getElementById("playerRtxVideoSelect").scrollIntoView({ block: "center" })`);
    const settingsLayout = await window.webContents.executeJavaScript(`(() => {
      const control = document.getElementById("playerRtxVideoSelect");
      const bounds = control.getBoundingClientRect();
      return { visible: control.checkVisibility(), top: bounds.top, bottom: bounds.bottom, height: innerHeight,
        menuClass: document.getElementById("playerSettingsMenu").className };
    })()`);
    assert.ok(settingsLayout.visible && settingsLayout.top >= 0 && settingsLayout.bottom <= settingsLayout.height,
      JSON.stringify(settingsLayout));
    window.webContents.invalidate();
    await delay(200);
    writeFileSync(join(runDirectory, "rtx-settings.png"), (await window.webContents.capturePage()).toPNG());
    await window.webContents.executeJavaScript(`(() => {
      const select = document.getElementById("playerRtxVideoSelect");
      select.value = "off"; select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await waitFor(() => rtxVideo.get().mode === "off", 3000, "RTX Off setting through preload IPC");
    assert.ok(!(await session.query("vf")).some(filter => filter.label === "seeing-stone-rtx"));
    await rtxVideo.setMode("auto");
    await waitFor(() => rtxVideo.get().status === "enabled", 7000, "RTX re-enable during playback");
    await window.webContents.executeJavaScript(`document.getElementById("playerSettingsButton").click()`);
  }
  const tracks = await session.query("track-list");
  assert.ok(Array.isArray(tracks) && tracks.some((track) => track?.type === "video"), "Production bridge did not expose a video track.");
  await session.command({ kind: "pause" });
  await waitFor(async () => await session.query("pause") === true, 2000, "production pause command");
  for (const rate of [1.04, 0.94, 1]) {
    await session.command({ kind: "rate", rate });
    await waitFor(async () => Math.abs(Number(await session.query("speed")) - rate) < 0.001, 2000, `playback rate ${rate}`);
  }
  await session.command({ kind: "seek", positionTicks: 2_500_000 });
  await waitFor(async () => Math.abs(Number(await session.query("time-pos")) - 0.25) < 0.1, 2000, "native exact seek");
  await session.command({ kind: "play" });
  if (!cpuReadback) {
    const steadyStateStart = await session.query("seeing-stone-frame-stats");
    await waitFor(async () => {
      const stats = await session.query("seeing-stone-frame-stats");
      return stats.renderedFrames >= steadyStateStart.renderedFrames + 6;
    }, 5000, "shared-texture slot reuse during steady playback");
  }
  const beforeReload = await session.query("seeing-stone-frame-stats");
  const previousDiscoveryRequests = discoveryRequests;
  const reloaded = new Promise((resolveLoaded) => window.webContents.once("did-finish-load", resolveLoaded));
  window.webContents.reload();
  await reloaded;
  await waitFor(() => discoveryRequests > previousDiscoveryRequests, 3000, "isolated renderer reinitialization");
  await revealFixtureViewport();
  await waitFor(async () => {
    const stats = await session.query("seeing-stone-frame-stats");
    return stats.renderedFrames > beforeReload.renderedFrames;
  }, 7500, "frames after production renderer reload");
  window.setSize(1280, 800);
  let presenterLayers = [];
  if (cpuReadback) {
    await waitFor(async () => {
      const stats = await session.query("seeing-stone-frame-stats");
      presenterLayers = await window.webContents.executeJavaScript(`[
        document.getElementById("libmpvVideoSurface")?.style.zIndex,
        document.getElementById("libmpvVideoSurfaceBack")?.style.zIndex,
      ].filter(Boolean).map(Number)`);
      return stats.readbackFrames > 0 && presenterLayers.length === 1 && presenterLayers[0] === 1;
    }, 5000, "CPU readback presenter layer and native readback frames");
  } else {
    await waitFor(async () => {
      presenterLayers = await window.webContents.executeJavaScript(`[
        document.getElementById("libmpvVideoSurface")?.style.zIndex,
        document.getElementById("libmpvVideoSurfaceBack")?.style.zIndex,
      ].filter(Boolean).map(Number)`);
      return presenterLayers.length === 2 && presenterLayers.every((layer) => layer === 1 || layer === 2);
    }, 3000, "both bounded production presenter layers");
  }
  window.setSize(1120, 780);
  await delay(500);
  const presentedImageHashes = new Set();
  if (stress) {
    window.showInactive();
    for (let cycle = 0; cycle < 10; cycle++) {
      const before = await session.query("seeing-stone-frame-stats");
      window.setFullScreen(cycle % 2 === 0);
      window.emit(cycle % 2 === 0 ? "maximize" : "unmaximize");
      await waitFor(async () => (await session.query("seeing-stone-frame-stats")).renderedFrames >= before.renderedFrames + 30,
        5000, `advancing video after window transition ${cycle}`);
      await delay(1500);
      const hash = await window.webContents.executeJavaScript(`(() => {
        const canvases = [...document.querySelectorAll('canvas[id^="libmpvVideoSurface"]')];
        const canvas = canvases.sort((left, right) => Number(right.style.zIndex) - Number(left.style.zIndex))[0];
        if (!canvas) throw new Error('No presented video canvas');
        const data = canvas.toDataURL();
        let hash = 2166136261;
        for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data.charCodeAt(index), 16777619);
        return hash >>> 0;
      })()`);
      presentedImageHashes.add(hash);
    }
    assert.ok(presentedImageHashes.size > 1, "Native frame counters advanced but the displayed video image stayed frozen.");
    window.setFullScreen(false);
  }
  if (!stress) assert.equal(window.isVisible(), false, "The isolated smoke window became visible.");
  const frameStats = await session.query("seeing-stone-frame-stats");
  await session.stop();
  assert.equal(bridge.sharedTextureSlots.pendingCount, 0, "Imported references remain after playback stopped.");
  const rotated = existsSync(`${diagnosticLogPath}.1`);
  const diagnosticEvents = ((rotated ? readFileSync(`${diagnosticLogPath}.1`, "utf8") : "") + readFileSync(diagnosticLogPath, "utf8"))
    .trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  if (!cpuReadback) {
    const eventNames = diagnosticEvents.map((event) => event.event);
    assert.ok(eventNames.includes("texture-renderer-receipt"), "Shared texture was not received by the renderer.");
    assert.ok(eventNames.includes("texture-video-frame-created"), "Shared texture did not create a VideoFrame.");
    assert.ok(eventNames.includes("texture-video-frame-closed"), "Shared texture VideoFrame was not closed.");
    assert.ok(eventNames.includes("texture-electron-all-references-released"), "Electron's managed texture reference release did not complete.");
    assert.ok(eventNames.includes("texture-slot-reusable"), "No native texture slot reached the definitive reusable state.");
    const tracked = diagnosticEvents.filter(event => event.event === "texture-slot-tracked").length;
    const released = diagnosticEvents.filter(event => event.event === "texture-slot-reusable").length;
    if (!rotated) assert.equal(released, tracked, "Imported texture references leaked after playback stopped.");
    else assert.ok(Math.abs(released - tracked) <= 3, "Rotated logs contain an unbounded texture-reference imbalance.");
    assert.ok(!eventNames.includes("texture-lifecycle-violation"), "A shared-texture lifecycle assertion failed.");
  }
  await shutdown();
  writeResult({
    result: "passed",
    presenter: cpuReadback ? "cpu-readback-preload" : "production-preload",
    presenterLayers,
    trackCount: tracks.length,
    playbackRates: [1.04, 0.94, 1],
    startPaused,
    httpSource,
    httpSubtitle,
    rtx,
    outputResizes,
    performance: performanceResult,
    exactSeekSeconds: 0.25,
    rendererReload: true,
    resizeTested: true,
    stressCycles: stress ? 10 : 0,
    distinctPresentedImages: presentedImageHashes.size,
    frameStats,
  });
  app.quit();
}).catch(async (error) => {
  process.stderr.write(`${error?.stack || String(error)}\n`);
  writeResult({ result: "failed", code: error?.code ?? null, message: error?.message ?? String(error) });
  await shutdown();
  app.exit(1);
});

setTimeout(async () => {
  process.stderr.write("Integrated libmpv transport smoke timed out.\n");
  writeResult({ result: "failed", code: "SMOKE_TIMEOUT", message: "Integrated libmpv transport smoke timed out." });
  await shutdown();
  app.exit(1);
}, performanceSeconds * 1000 + (stress ? 90_000 : 60_000)).unref();
