import { dirname } from "node:path";
import { BrowserWindow, type IpcMain, screen, sharedTexture } from "electron";
import { AppError } from "./errors";
import type { RtxVideoService } from "./rtxVideo";
import { logger } from "./logger";
import { isStrictlyNewerFrameSequence } from "./libMpvFrameOrder";
import { libMpvOutputSize, type VideoOutputSize } from "./libMpvOutputSize";
import {
  LibMpvDiagnosticLog,
  type LibMpvDiagnosticSettings,
} from "./libMpvDiagnostics";
import {
  SharedTextureSlotLifecycle,
  type SharedTextureSlotLifecycleEvent,
} from "./libMpvSharedTextureLifecycle";
import type {
  LibMpvGeneration,
  LibMpvHostCommand,
  LibMpvHostSource,
  LibMpvHostViewport,
  LibMpvNativeBridge,
  LibMpvNativeSink,
} from "./libMpvHost";

export const LIBMPV_PRESENTER_IPC = Object.freeze({
  listenerReady: "seeing-stone:libmpv-presenter-listener-ready",
  start: "seeing-stone:libmpv-presenter-start",
  ready: "seeing-stone:libmpv-presenter-ready",
  stop: "seeing-stone:libmpv-presenter-stop",
  cpuFrame: "seeing-stone:libmpv-presenter-cpu-frame",
  presented: "seeing-stone:libmpv-presenter-presented",
  recover: "seeing-stone:libmpv-presenter-recover",
  textureLifecycle: "seeing-stone:libmpv-presenter-texture-lifecycle",
  error: "seeing-stone:libmpv-presenter-error",
  viewportRefresh: "seeing-stone:libmpv-viewport-refresh",
});

interface NativeFrame {
  slot: number;
  sequence: number;
  width: number;
  height: number;
  timestampMicroseconds: number;
  ntHandle?: Buffer;
  pixels?: Buffer;
  pixelFormat?: "rgba";
  readbackMilliseconds?: number;
}

interface NativeStats {
  width: number;
  height: number;
  renderedFrames: number;
  droppedFrames: number;
  readbackFrames?: number;
  readbackFailures?: number;
  outstandingFrames: number;
  poolSize: number;
  unusable: boolean;
}

interface NativeDiagnosticEvent {
  kind: string;
  prefix?: string;
  level?: string;
  text?: string;
  error?: number;
}

interface NativeProducer {
  nextFrame(): NativeFrame | null;
  releaseFrame(slot: number, sequence: number): boolean;
  command(values: string[]): void;
  getProperty(name: string): unknown;
  drainDiagnostics(): NativeDiagnosticEvent[];
  setSuspended(suspended: boolean): void;
  resize(width: number, height: number): Promise<void>;
  getStats(): NativeStats;
  destroy(): void;
}

interface NativeAddon {
  probeLibMpvRuntime(options: { libraryPath: string; expectedClientApiVersion: string; iterations: number }): {
    clientApiVersion: string;
    completedIterations: number;
  };
  LibMpvVideoProducer: new (options: {
    libraryPath: string;
    angleDirectory: string;
    sourcePath: string;
    width: number;
    height: number;
    poolSize: number;
    loop: boolean;
    audioEnabled: boolean;
    hardwareDecodingMode: "current" | "software" | "auto-copy";
    diagnosticLogging: boolean;
    cpuReadback: boolean;
    startPositionSeconds: number;
    startPaused: boolean;
    liveTimeshift?: boolean;
  }) => NativeProducer;
}

interface PendingOpen {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  firstFramePresented: boolean;
}

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));
const PLAYER_VIEWPORT_READY_TIMEOUT_MS = 5_000;
const PRESENTATION_ACK_TIMEOUT_MS = 5_000;
const PRESENTER_RECOVERY_DEBOUNCE_MS = 150;
const TEXTURE_POOL_STALL_TIMEOUT_MS = 1_500;
const MAX_TEXTURE_POOL_RECOVERIES = 2;
const TEXTURE_RELEASE_TIMEOUT_MS = 5_000;
const DIAGNOSTIC_POLL_INTERVAL_MS = 1_000;
const DIAGNOSTIC_COUNTER_INTERVAL = 5;
const diagnosticProperties = [
  "video-codec", "video-codec-name", "video-format", "video-params", "video-dec-params", "video-out-params",
  "container-fps", "estimated-vf-fps", "display-fps", "deinterlace", "hwdec", "hwdec-current", "hwdec-codecs",
  "current-vo", "gpu-api", "gpu-context", "video-sync", "interpolation", "vd-lavc-threads", "vd-lavc-dr",
  "vd-lavc-framedrop", "decoder-frame-drop-count", "frame-drop-count", "vo-drop-frame-count", "mistimed-frame-count",
] as const;

function generationMatches(left: LibMpvGeneration | null, right: LibMpvGeneration): boolean {
  return Boolean(left && left.playback === right.playback && left.surface === right.surface);
}

/**
 * Main-process-only Electron/libmpv transport. Native handles and controlled
 * paths terminate here and are never reachable from contextBridge.
 */
export class ElectronLibMpvBridge implements LibMpvNativeBridge {
  private readonly addon: NativeAddon;
  private sink: LibMpvNativeSink | null = null;
  private producer: NativeProducer | null = null;
  private generation: LibMpvGeneration | null = null;
  private openingGeneration: LibMpvGeneration | null = null;
  private openRevision = 0;
  private stopping: Promise<void> | null = null;
  private viewport: LibMpvHostViewport = { width: 0, height: 0, visible: false, revision: 0, deviceScaleFactor: 1 };
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private pumping: object | null = null;
  private stopped = true;
  private destroyed = false;
  private listenerReady = false;
  private presenterReady = false;
  private awaitingPresentedSequence: number | null = null;
  private presentationTimer: ReturnType<typeof setTimeout> | null = null;
  private presenterRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private surfaceEpoch = 0;
  private pendingOpen: PendingOpen | null = null;
  private lastTransferredSequence = 0;
  private texturePoolStalledAt: number | null = null;
  private texturePoolRecoveries = 0;
  private presentationsSincePoolRecovery = 0;
  private awaitingCpuFrameRelease: { slot: number; sequence: number } | null = null;
  private diagnosticsTimer: ReturnType<typeof setInterval> | null = null;
  private diagnosticPollCount = 0;
  private lastDiagnosticSignature = "";
  private readonly diagnosticLog: LibMpvDiagnosticLog | null;
  private readonly sharedTextureSlots: SharedTextureSlotLifecycle;
  private outputSize: VideoOutputSize = { width: 1920, height: 1080 };
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private resizing = false;
  private failedSize: string | null = null;
  private resolutionFallbackReason: string | null = null;
  private presentedFrames = 0;
  private presentationTimes: number[] = [];

  private readonly onDisplayChanged = (): void => {
    if (this.destroyed || this.window.isDestroyed()) return;
    this.window.webContents.send(LIBMPV_PRESENTER_IPC.viewportRefresh);
    this.scheduleOutputResize();
  };

  private readonly onListenerReady = (event: Electron.IpcMainEvent): void => {
    if (!this.authorized(event)) return;
    this.listenerReady = true;
    if (this.producer && !this.stopped) this.startPresenter();
  };

  private readonly onPresenterReady = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.authorized(event) || !this.matchesSurface(input)) return;
    this.presenterReady = true;
    this.schedulePump();
  };

  private readonly onPresented = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.authorized(event) || !this.matchesSurface(input)) return;
    const record = input as Record<string, unknown>;
    if (!Number.isSafeInteger(record.sequence)) return;
    if (record.sequence !== this.awaitingPresentedSequence) return;
    this.presentedFrames += 1;
    const now = performance.now();
    this.presentationTimes.push(now);
    this.presentationTimes = this.presentationTimes.filter((time) => time >= now - 2_000);
    const presentationMode = this.diagnostics?.presentationMode ?? "shared-texture";
    if (presentationMode === "cpu-readback") this.releasePendingCpuFrame(Number(record.sequence));
    this.diagnosticLog?.write("presentation-complete", {
      presentationMode,
      sequence: Number(record.sequence),
      durationMilliseconds: Number.isFinite(record.durationMilliseconds) ? record.durationMilliseconds : null,
    });
    this.awaitingPresentedSequence = null;
    if (this.presentationTimer) clearTimeout(this.presentationTimer);
    this.presentationTimer = null;
    if (++this.presentationsSincePoolRecovery >= 6) this.texturePoolRecoveries = 0;
    const firstPresentation = Boolean(this.pendingOpen && !this.pendingOpen.firstFramePresented);
    if (firstPresentation && !this.window.isDestroyed()) this.window.webContents.invalidate();
    if (this.pendingOpen && !this.pendingOpen.firstFramePresented) {
      this.pendingOpen.firstFramePresented = true;
      clearTimeout(this.pendingOpen.timer);
      const pending = this.pendingOpen;
      this.pendingOpen = null;
      pending.resolve();
      this.sink?.event(this.generation!, { kind: "ready" });
    }
    this.schedulePump();
  };

  private readonly onPresenterError = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.authorized(event) || !this.matchesSurface(input)) return;
    this.fail("PRESENTER_INITIALIZATION_FAILED");
  };

  private readonly onPresenterRecover = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.authorized(event) || !this.matchesSurface(input)) return;
    const record = input as Record<string, unknown>;
    this.requestPresenterRecovery(typeof record.reason === "string" ? record.reason : "renderer-request");
  };

  private readonly onTextureLifecycle = (event: Electron.IpcMainEvent, input: unknown): void => {
    if (!this.authorized(event) || !input || typeof input !== "object") return;
    const record = input as Record<string, unknown>;
    const sequence = Number(record.sequence);
    const surfaceGeneration = Number(record.surfaceGeneration);
    const phase = typeof record.phase === "string" ? record.phase : "";
    if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(surfaceGeneration)) return;
    if (!this.sharedTextureSlots.matches(sequence, surfaceGeneration)) {
      // Renderer lifecycle messages are telemetry. The managed GPU release may
      // have completed before a late diagnostic message reaches main.
      return;
    }
    this.diagnosticLog?.write(`texture-${phase}`, {
      sequence,
      surfaceGeneration,
      textureId: typeof record.textureId === "string" ? record.textureId : null,
      reason: typeof record.reason === "string" ? record.reason : null,
    });
  };

  constructor(
    private readonly window: BrowserWindow,
    private readonly ipcMain: IpcMain,
    private readonly libraryPath: string,
    nativeAddonPath: string,
    expectedClientApiVersion: string,
    private readonly diagnostics?: LibMpvDiagnosticSettings,
    private readonly rtxVideo?: RtxVideoService,
  ) {
    this.diagnosticLog = diagnostics?.enabled ? new LibMpvDiagnosticLog(diagnostics) : null;
    this.sharedTextureSlots = new SharedTextureSlotLifecycle((event, state) => {
      this.logSharedTextureSlotLifecycle(event, state);
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    this.addon = require(nativeAddonPath) as NativeAddon;
    if (typeof this.addon.LibMpvVideoProducer !== "function" || typeof this.addon.probeLibMpvRuntime !== "function"
      || ((diagnostics?.presentationMode ?? "shared-texture") === "shared-texture" && !sharedTexture)) {
      throw new AppError("LIBMPV_NATIVE_UNAVAILABLE", "The experimental playback bridge is unavailable.", 503);
    }
    const probe = this.addon.probeLibMpvRuntime({
      libraryPath,
      expectedClientApiVersion,
      iterations: 1,
    });
    if (probe.clientApiVersion !== expectedClientApiVersion || probe.completedIterations !== 1) {
      throw new AppError("LIBMPV_ABI_INCOMPATIBLE", "The experimental playback runtime is incompatible.", 503);
    }
    ipcMain.on(LIBMPV_PRESENTER_IPC.listenerReady, this.onListenerReady);
    ipcMain.on(LIBMPV_PRESENTER_IPC.ready, this.onPresenterReady);
    ipcMain.on(LIBMPV_PRESENTER_IPC.presented, this.onPresented);
    ipcMain.on(LIBMPV_PRESENTER_IPC.recover, this.onPresenterRecover);
    ipcMain.on(LIBMPV_PRESENTER_IPC.textureLifecycle, this.onTextureLifecycle);
    ipcMain.on(LIBMPV_PRESENTER_IPC.error, this.onPresenterError);
    window.webContents.on("did-start-loading", () => {
      this.listenerReady = false;
      this.presenterReady = false;
    });
    window.webContents.on("did-finish-load", () => {
      if (this.producer && !this.stopped && this.listenerReady) this.startPresenter();
    });
    window.on("minimize", () => {
      this.producer?.setSuspended(true);
    });
    window.on("restore", () => {
      // Window minimization is separate from renderer layout. Overwriting the
      // last visible viewport here leaves later playback stuck after restore.
      if (!this.resizing) this.producer?.setSuspended(!this.viewport.visible);
      this.requestPresenterRecovery("window-restore");
    });
    window.on("maximize", () => this.requestPresenterRecovery("window-maximize"));
    window.on("unmaximize", () => this.requestPresenterRecovery("window-unmaximize"));
    window.on("enter-full-screen", () => this.requestPresenterRecovery("window-enter-full-screen"));
    window.on("leave-full-screen", () => this.requestPresenterRecovery("window-leave-full-screen"));
    window.on("move", this.onDisplayChanged);
    screen.on("display-metrics-changed", this.onDisplayChanged);
    screen.on("display-added", this.onDisplayChanged);
    screen.on("display-removed", this.onDisplayChanged);
  }

  async initialize(sink: LibMpvNativeSink): Promise<void> {
    if (this.destroyed) throw new AppError("LIBMPV_HOST_DESTROYED", "The experimental player host was closed.", 409);
    this.sink = sink;
  }

  async open(source: LibMpvHostSource, startPositionTicks: number, generation: LibMpvGeneration): Promise<void> {
    if (this.destroyed || !this.sink) throw new AppError("LIBMPV_UNAVAILABLE", "The experimental player is unavailable.", 503);
    const revision = ++this.openRevision;
    this.openingGeneration = { ...generation };
    await this.stopCurrent();
    this.assertOpening(revision);
    this.generation = { ...generation };
    // A remote SyncPlay queue reaches main before the renderer has necessarily
    // opened its player shell. Starting the producer while the viewport is still
    // hidden suspends frame delivery, so the first-frame gate can otherwise time
    // out on whichever computer did not select the item. Local starts normally
    // satisfy this immediately because their shell is opened before playback.
    await this.waitForPlayerViewport(revision);
    this.assertOpening(revision);
    this.stopped = false;
    this.presenterReady = false;
    this.lastTransferredSequence = 0;
    this.texturePoolStalledAt = null;
    this.texturePoolRecoveries = 0;
    this.presentationsSincePoolRecovery = 0;
    this.presentedFrames = 0;
    this.presentationTimes = [];
    this.resizing = false;
    this.failedSize = null;
    this.resolutionFallbackReason = null;
    this.outputSize = this.desiredOutputSize();
    try {
      const createProducer = (size: VideoOutputSize) => new this.addon.LibMpvVideoProducer({
        libraryPath: this.libraryPath,
        angleDirectory: dirname(process.execPath),
        sourcePath: source.location,
        width: size.width,
        height: size.height,
        poolSize: 3,
        loop: false,
        audioEnabled: true,
        hardwareDecodingMode: this.diagnostics?.decoderMode ?? "current",
        diagnosticLogging: Boolean(this.rtxVideo) || (this.diagnostics?.enabled ?? false),
        cpuReadback: this.diagnostics?.presentationMode === "cpu-readback",
        startPositionSeconds: Math.max(0, startPositionTicks / 10_000_000),
        startPaused: source.initialPaused === true,
        liveTimeshift: source.liveTimeshift === true,
      });
      try {
        this.producer = createProducer(this.outputSize);
      } catch (error) {
        if (!(error instanceof Error) || !/LIBMPV_ANGLE_(TEXTURE|SHARED_HANDLE|MAKE_CURRENT)/.test(error.message)) throw error;
        this.failedSize = this.sizeKey(this.outputSize);
        const fallback = this.desiredOutputSize(true);
        if (this.sizeKey(fallback) === this.failedSize) throw error;
        this.outputSize = fallback;
        this.producer = createProducer(fallback);
        this.resolutionFallbackReason = "The requested output could not be allocated; using output up to 1080p.";
      }
    } catch {
      this.stopped = true;
      throw new AppError("LIBMPV_INITIALIZATION_FAILED", "The experimental player could not initialize.", 503);
    }
    this.rtxVideo?.attach(this.producer);
    this.startDiagnostics();
    const firstFrame = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingOpen?.timer !== timer) return;
        this.pendingOpen = null;
        reject(new AppError("LIBMPV_FIRST_FRAME_TIMEOUT", "The experimental player did not present its first frame.", 503));
      }, Math.max(1_000, Math.min(30_000, source.startupTimeoutMilliseconds ?? 10_000)));
      this.pendingOpen = { resolve, reject, timer, firstFramePresented: false };
    });
    if (this.listenerReady) this.startPresenter();
    await firstFrame.catch(async (error) => {
      // A cancelled open must not tear down the channel that superseded it.
      if (revision === this.openRevision) await this.stopCurrent();
      throw error;
    }).finally(() => {
      if (revision === this.openRevision) this.openingGeneration = null;
    });
  }

  async command(command: LibMpvHostCommand, generation: LibMpvGeneration): Promise<void> {
    const producer = this.currentProducer(generation);
    const values = (() => {
      switch (command.kind) {
        case "play": return ["set", "pause", "no"];
        case "pause": return ["set", "pause", "yes"];
        case "seek": return ["seek", String(command.positionTicks / 10_000_000), "absolute+exact"];
        case "seek-relative": return ["seek", String(command.deltaTicks / 10_000_000), "relative+exact"];
        case "rate": return ["set", "speed", String(command.rate)];
        case "volume": return ["set", "volume", String(command.volume)];
        case "select-audio": return ["set", "aid", command.trackId === null ? "no" : String(command.trackId)];
        case "select-subtitle": return ["set", "sid", command.trackId === null ? "no" : String(command.trackId)];
        case "add-subtitle": return ["sub-add", command.location, command.select ? "select" : "auto", command.title, command.language];
        case "load": return ["loadfile", command.source.location, "replace"];
        case "show-message": return ["show-text", command.message, String(command.durationMilliseconds)];
      }
    })();
    producer.command(values);
  }

  async query(property: string, generation: LibMpvGeneration): Promise<unknown> {
    if (!/^[a-z0-9-]{1,128}$/.test(property)) return null;
    if (property === "fullscreen") return this.window.isFullScreen();
    if (property === "window-maximized") return this.window.isMaximized();
    if (property === "seeing-stone-frame-stats") {
      const times = this.presentationTimes.filter((time) => time >= performance.now() - 2_000);
      const presentationFps = times.length > 1 ? (times.length - 1) * 1_000 / Math.max(1, times.at(-1)! - times[0]) : 0;
      const producer = this.currentProducer(generation);
      const stats = producer.getStats();
      const mpvDropped = producer.getProperty("frame-drop-count");
      return { ...stats, droppedFrames: stats.droppedFrames
        + (typeof mpvDropped === "number" && Number.isFinite(mpvDropped) ? Math.max(0, mpvDropped) : 0),
        outputWidth: this.outputSize.width, outputHeight: this.outputSize.height,
        presentedFrames: this.presentedFrames, presentationFps: Math.round(presentationFps * 100) / 100,
        resolutionFallbackReason: this.resolutionFallbackReason };
    }
    return this.currentProducer(generation).getProperty(property);
  }

  updateViewport(viewport: LibMpvHostViewport, generation?: LibMpvGeneration): void {
    if (generation && !generationMatches(this.generation, generation)) return;
    const wasVisible = this.viewport.visible;
    this.viewport = {
      ...viewport,
      width: Math.max(0, viewport.width),
      height: Math.max(0, viewport.height),
      deviceScaleFactor: Math.max(0.5, Math.min(4, viewport.deviceScaleFactor)),
    };
    if (!this.resizing) this.producer?.setSuspended(!this.viewport.visible || this.window.isMinimized());
    this.scheduleOutputResize();
    if (!wasVisible && this.viewport.visible) this.requestPresenterRecovery("viewport-visible");
    if (this.viewport.visible) this.schedulePump();
  }

  async stop(generation: LibMpvGeneration): Promise<void> {
    if (!generationMatches(this.generation, generation) && !generationMatches(this.openingGeneration, generation)) return;
    this.openRevision += 1;
    this.openingGeneration = null;
    await this.stopCurrent();
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.window.removeListener("move", this.onDisplayChanged);
    screen.removeListener("display-metrics-changed", this.onDisplayChanged);
    screen.removeListener("display-added", this.onDisplayChanged);
    screen.removeListener("display-removed", this.onDisplayChanged);
    this.openRevision += 1;
    this.openingGeneration = null;
    await this.stopCurrent();
    this.sink = null;
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.listenerReady, this.onListenerReady);
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.ready, this.onPresenterReady);
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.presented, this.onPresented);
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.recover, this.onPresenterRecover);
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.textureLifecycle, this.onTextureLifecycle);
    this.ipcMain.removeListener(LIBMPV_PRESENTER_IPC.error, this.onPresenterError);
  }

  private authorized(event: Electron.IpcMainEvent): boolean {
    return !this.window.isDestroyed() && event.sender === this.window.webContents && event.senderFrame === event.sender.mainFrame;
  }

  private assertOpening(revision: number): void {
    if (this.destroyed || revision !== this.openRevision) {
      throw new AppError("PLAYBACK_CANCELLED", "Playback was cancelled.", 409);
    }
  }

  private async waitForPlayerViewport(revision: number): Promise<void> {
    const deadline = Date.now() + PLAYER_VIEWPORT_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      this.assertOpening(revision);
      if (!this.window.isDestroyed() && !this.window.isMinimized()
        && this.viewport.visible && this.viewport.width >= 16 && this.viewport.height >= 16) return;
      await delay(25);
    }
    this.assertOpening(revision);
    logger.warn("The video viewport did not become ready before playback startup.", {
      visible: this.viewport.visible,
      width: this.viewport.width,
      height: this.viewport.height,
      revision: this.viewport.revision,
      windowDestroyed: this.window.isDestroyed(),
      windowMinimized: !this.window.isDestroyed() && this.window.isMinimized(),
    });
    throw new AppError(
      "LIBMPV_VIEWPORT_NOT_READY",
      "The player screen did not become ready for video. Restore the app window and try playback again.",
      503,
    );
  }

  private matchesSurface(input: unknown): boolean {
    if (!input || typeof input !== "object") return false;
    return (input as Record<string, unknown>).surfaceGeneration === this.surfaceEpoch;
  }

  private currentProducer(generation: LibMpvGeneration): NativeProducer {
    if (this.stopped || !generationMatches(this.generation, generation) || !this.producer) {
      throw new AppError("PLAYBACK_CANCELLED", "Playback was cancelled.", 409);
    }
    return this.producer;
  }

  private sizeKey(size: VideoOutputSize): string { return `${size.width}x${size.height}`; }

  private desiredOutputSize(force1080p = false): VideoOutputSize {
    const display = screen.getDisplayMatching(this.window.getBounds());
    return libMpvOutputSize(this.viewport, {
      width: Math.round(display.bounds.width * display.scaleFactor),
      height: Math.round(display.bounds.height * display.scaleFactor),
    }, force1080p || this.diagnostics?.presentationMode === "cpu-readback");
  }

  private scheduleOutputResize(): void {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    if (!this.producer || this.stopped || this.destroyed || this.resizing || !this.viewport.visible
      || this.window.isDestroyed() || this.window.isMinimized()) return;
    const size = this.desiredOutputSize();
    if (this.sizeKey(size) === this.sizeKey(this.outputSize) || this.sizeKey(size) === this.failedSize) return;
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      void this.resizeOutput();
    }, PRESENTER_RECOVERY_DEBOUNCE_MS);
  }

  private async resizeOutput(): Promise<void> {
    const producer = this.producer;
    if (!producer || this.stopped || this.destroyed || this.resizing || !this.viewport.visible || this.window.isMinimized()) return;
    const size = this.desiredOutputSize();
    if (this.sizeKey(size) === this.sizeKey(this.outputSize) || this.sizeKey(size) === this.failedSize) return;
    this.resizing = true;
    this.presenterReady = false;
    this.surfaceEpoch += 1;
    this.pumping = null;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    if (this.presentationTimer) clearTimeout(this.presentationTimer);
    this.presentationTimer = null;
    this.releasePendingCpuFrame(this.awaitingPresentedSequence ?? -1);
    this.awaitingPresentedSequence = null;
    const current = () => this.producer === producer && !this.stopped && !this.destroyed;
    let releaseTimedOut = false;
    try {
      producer.setSuspended(true);
      this.window.webContents.send(LIBMPV_PRESENTER_IPC.stop);
      const deadline = Date.now() + TEXTURE_RELEASE_TIMEOUT_MS;
      while (current() && (producer.getStats().outstandingFrames > 0 || this.sharedTextureSlots.pendingCount > 0)) {
        if (Date.now() >= deadline) { releaseTimedOut = true; break; }
        await delay(10);
      }
      if (!current()) return;
      if (releaseTimedOut) {
        this.fail("LIBMPV_TEXTURE_RELEASE_TIMEOUT");
        // Stop audio and use the existing conservative native quarantine path.
        void this.stopCurrent();
        return;
      }
      await producer.resize(size.width, size.height);
      if (!current()) return;
      this.outputSize = size;
      this.failedSize = null;
      this.resolutionFallbackReason = null;
      this.diagnosticLog?.write("output-resized", { ...size });
    } catch {
      if (!current()) return;
      this.failedSize = this.sizeKey(size);
      this.resolutionFallbackReason = "The requested output could not be allocated; keeping the previous output size.";
      this.diagnosticLog?.write("output-resize-fallback", { requested: size, actual: this.outputSize });
    } finally {
      // A cancelled resize must never change its replacement session.
      if (this.producer === producer) {
        this.resizing = false;
        if (current() && !releaseTimedOut) {
          this.presentationTimes = [];
          producer.setSuspended(!this.viewport.visible || this.window.isMinimized());
          this.startPresenter();
          this.scheduleOutputResize();
        }
      }
    }
  }

  private startPresenter(): void {
    if (!this.producer || this.stopped || this.resizing || this.window.isDestroyed()) return;
    this.pumping = null;
    this.presenterReady = false;
    this.awaitingPresentedSequence = null;
    if (this.presentationTimer) clearTimeout(this.presentationTimer);
    this.presentationTimer = null;
    this.surfaceEpoch += 1;
    this.window.webContents.send(LIBMPV_PRESENTER_IPC.start, {
      surfaceGeneration: this.surfaceEpoch,
      mechanism: this.diagnostics?.presentationMode === "cpu-readback" ? "cpu-readback-canvas" : "image-bitmap-renderer",
      textureLifecycleLogging: Boolean(this.diagnosticLog),
      width: this.outputSize.width,
      height: this.outputSize.height,
    });
  }

  private requestPresenterRecovery(reason: string): void {
    if (!this.producer || this.stopped || this.destroyed || this.window.isDestroyed() || !this.listenerReady) return;
    // Stop feeding the stale surface immediately. The producer (and therefore
    // audio) remains alive while preload releases the old canvas textures and
    // acknowledges a fresh pair of presentation canvases.
    this.presenterReady = false;
    if (this.presenterRecoveryTimer) clearTimeout(this.presenterRecoveryTimer);
    this.presenterRecoveryTimer = setTimeout(() => {
      this.presenterRecoveryTimer = null;
      if (!this.producer || this.stopped || this.destroyed || this.window.isDestroyed() || !this.listenerReady) return;
      this.diagnosticLog?.write("presenter-recovery", { reason, surfaceGeneration: this.surfaceEpoch });
      if (this.sizeKey(this.desiredOutputSize()) !== this.sizeKey(this.outputSize)
        && this.sizeKey(this.desiredOutputSize()) !== this.failedSize) {
        this.scheduleOutputResize();
        return;
      }
      this.releasePendingCpuFrame(this.awaitingPresentedSequence ?? -1);
      this.startPresenter();
      this.window.webContents.invalidate();
    }, PRESENTER_RECOVERY_DEBOUNCE_MS);
  }

  private schedulePump(retryMilliseconds = 0): void {
    if (this.stopped || this.destroyed || !this.presenterReady || !this.viewport.visible || this.window.isMinimized()
      || this.awaitingPresentedSequence !== null || this.pumpTimer) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      void this.pumpOne();
    }, retryMilliseconds);
  }

  private async pumpOne(): Promise<void> {
    if (this.pumping || this.stopped || !this.presenterReady || !this.viewport.visible || !this.producer || this.window.isDestroyed() || this.window.isMinimized()) {
      this.schedulePump(4);
      return;
    }
    const producer = this.producer;
    const surfaceGeneration = this.surfaceEpoch;
    const generation = this.generation && { ...this.generation };
    let frame: NativeFrame | null = null;
    try {
      frame = producer.nextFrame();
    } catch {
      this.fail("LIBMPV_RENDER_FAILED");
      return;
    }
    if (!frame) {
      // A completed presentation does not guarantee a free native slot: a lost
      // release can fill the pool after the last presentation was acknowledged.
      // The acknowledgement timeout cannot detect this state.
      const stats = producer.getStats();
      if ((this.diagnostics?.presentationMode ?? "shared-texture") === "shared-texture"
        && stats.poolSize > 0 && stats.outstandingFrames >= stats.poolSize) {
        this.texturePoolStalledAt ??= Date.now();
        if (Date.now() - this.texturePoolStalledAt >= TEXTURE_POOL_STALL_TIMEOUT_MS) {
          this.texturePoolStalledAt = null;
          this.presentationsSincePoolRecovery = 0;
          if (++this.texturePoolRecoveries > MAX_TEXTURE_POOL_RECOVERIES) {
            this.presenterReady = false;
            this.fail("LIBMPV_TEXTURE_POOL_STALLED");
            return;
          }
          this.requestPresenterRecovery("texture-pool-stalled");
          return;
        }
      } else this.texturePoolStalledAt = null;
      this.schedulePump(4);
      return;
    }
    this.texturePoolStalledAt = null;
    if (!isStrictlyNewerFrameSequence(this.lastTransferredSequence, frame.sequence)) {
      producer.releaseFrame(frame.slot, frame.sequence);
      this.schedulePump();
      return;
    }
    this.lastTransferredSequence = frame.sequence;
    const transfer = {};
    this.pumping = transfer;
    const isCurrentTransfer = () => this.pumping === transfer && this.producer === producer
      && this.surfaceEpoch === surfaceGeneration && !this.stopped;
    this.awaitingPresentedSequence = frame.sequence;
    this.presentationTimer = setTimeout(() => {
      if (this.awaitingPresentedSequence !== frame!.sequence) return;
      this.releasePendingCpuFrame(frame!.sequence);
      this.awaitingPresentedSequence = null;
      this.presentationTimer = null;
      this.requestPresenterRecovery("presentation-ack-timeout");
    }, PRESENTATION_ACK_TIMEOUT_MS);
    this.diagnosticLog?.write("frame-render-complete", {
      presentationMode: this.diagnostics?.presentationMode ?? "shared-texture",
      sequence: frame.sequence,
      slot: frame.slot,
      width: frame.width,
      height: frame.height,
      timestampMicroseconds: frame.timestampMicroseconds,
    });
    if (this.diagnostics?.presentationMode === "cpu-readback") {
      await this.sendCpuReadbackFrame(producer, frame);
      return;
    }
    let imported: ReturnType<typeof sharedTexture.importSharedTexture> | null = null;
    try {
      if (!frame.ntHandle) throw new Error("LIBMPV_SHARED_TEXTURE_HANDLE_MISSING");
      this.sharedTextureSlots.claim({
        slot: frame.slot,
        sequence: frame.sequence,
        surfaceGeneration,
        releaseNative: () => producer.releaseFrame(frame!.slot, frame!.sequence),
      });
      imported = sharedTexture.importSharedTexture({
        textureInfo: {
          pixelFormat: "bgra",
          codedSize: { width: frame.width, height: frame.height },
          visibleRect: { x: 0, y: 0, width: frame.width, height: frame.height },
          timestamp: frame.timestampMicroseconds,
          handle: { ntHandle: frame.ntHandle },
        },
        allReferencesReleased: () => {
          this.diagnosticLog?.write("texture-electron-all-references-released", {
            sequence: frame!.sequence,
            slot: frame!.slot,
          });
          try {
            if (!this.sharedTextureSlots.matches(frame!.sequence, surfaceGeneration)) return;
            this.sharedTextureSlots.markAllReferencesReleased(frame!.sequence);
          } catch (error) {
            this.textureLifecycleViolation(error instanceof Error ? error.message : String(error), {
              sequence: frame!.sequence,
              slot: frame!.slot,
            });
          }
        },
      });
      this.diagnosticLog?.write("texture-import", {
        sequence: frame.sequence,
        slot: frame.slot,
        textureId: imported.textureId,
        pixelFormat: "bgra",
      });
      this.diagnosticLog?.write("texture-send-start", {
        sequence: frame.sequence,
        slot: frame.slot,
        textureId: imported.textureId,
      });
      await sharedTexture.sendSharedTexture({
        frame: this.window.webContents.mainFrame,
        importedSharedTexture: imported,
      }, { sequence: frame.sequence, surfaceGeneration });
      // Channel changes and presenter resets may finish before this async send.
      // Its completion must not alter the replacement's frame or error state.
      if (!isCurrentTransfer()) return;
      this.diagnosticLog?.write("texture-send-complete", {
        sequence: frame.sequence,
        slot: frame.slot,
        textureId: imported.textureId,
      });
      this.diagnosticLog?.write("ipc-delivery", {
        presentationMode: "shared-texture",
        sequence: frame.sequence,
        transport: "Electron sharedTexture",
      });
      if (generation) {
        this.sink?.frame(generation, {
          sequence: frame.sequence,
          width: frame.width,
          height: frame.height,
          timestampMicroseconds: frame.timestampMicroseconds,
        });
      }
    } catch (error) {
      if (!isCurrentTransfer()) return;
      if (!imported && frame && this.sharedTextureSlots.matches(frame.sequence, surfaceGeneration)) {
        try { this.sharedTextureSlots.abandonUnimported(frame.sequence); } catch (releaseError) {
          this.textureLifecycleViolation(releaseError instanceof Error ? releaseError.message : String(releaseError), {
            sequence: frame.sequence,
            slot: frame.slot,
          });
        }
      }
      this.diagnosticLog?.write("texture-transfer-failed", {
        sequence: frame?.sequence ?? null,
        slot: frame?.slot ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      this.awaitingPresentedSequence = null;
      if (this.presentationTimer) clearTimeout(this.presentationTimer);
      this.presentationTimer = null;
      this.fail("LIBMPV_TEXTURE_TRANSFER_FAILED");
    } finally {
      imported?.release();
      if (this.pumping === transfer) {
        this.pumping = null;
        this.schedulePump();
      }
    }
  }

  private async sendCpuReadbackFrame(producer: NativeProducer, frame: NativeFrame): Promise<void> {
    this.awaitingCpuFrameRelease = { slot: frame.slot, sequence: frame.sequence };
    try {
      if (!frame.pixels || frame.pixelFormat !== "rgba") throw new Error("LIBMPV_CPU_READBACK_FRAME_INVALID");
      this.diagnosticLog?.write("readback-complete", {
        sequence: frame.sequence,
        slot: frame.slot,
        pixelFormat: "rgba",
        bytes: frame.pixels.byteLength,
        readbackMilliseconds: frame.readbackMilliseconds ?? null,
      });
      this.window.webContents.send(LIBMPV_PRESENTER_IPC.cpuFrame, {
        surfaceGeneration: this.surfaceEpoch,
        sequence: frame.sequence,
        width: frame.width,
        height: frame.height,
        timestampMicroseconds: frame.timestampMicroseconds,
        pixelFormat: "rgba",
        pixels: frame.pixels,
      });
      this.diagnosticLog?.write("ipc-delivery", {
        presentationMode: "cpu-readback",
        sequence: frame.sequence,
        bytes: frame.pixels.byteLength,
        transport: "ipcRenderer event",
      });
      if (this.generation) {
        this.sink?.frame(this.generation, {
          sequence: frame.sequence,
          width: frame.width,
          height: frame.height,
          timestampMicroseconds: frame.timestampMicroseconds,
        });
      }
    } catch {
      this.releasePendingCpuFrame(frame.sequence);
      this.awaitingPresentedSequence = null;
      if (this.presentationTimer) clearTimeout(this.presentationTimer);
      this.presentationTimer = null;
      this.fail("LIBMPV_CPU_FRAME_TRANSFER_FAILED");
    } finally {
      this.pumping = null;
      this.schedulePump();
    }
  }

  private startDiagnostics(): void {
    this.stopDiagnostics();
    if (this.producer && this.rtxVideo) {
      this.collectDiagnostics();
      this.diagnosticsTimer = setInterval(() => this.collectDiagnostics(), DIAGNOSTIC_POLL_INTERVAL_MS);
    }
    if (!this.diagnosticLog || !this.diagnostics || !this.producer) return;
    this.diagnosticPollCount = 0;
    this.lastDiagnosticSignature = "";
    this.diagnosticLog.write("session-config", {
      requestedDecoderMode: this.diagnostics.requestedDecoderMode,
      activeDecoderTestMode: this.diagnostics.decoderMode,
      configuredHwdec: this.diagnostics.hwdec,
      presentationMode: this.diagnostics.presentationMode,
      unsupportedReason: this.diagnostics.unsupportedReason,
      playbackEngine: "libmpv",
      videoOutput: "libmpv render API",
      renderApi: "OpenGL",
      gpuApi: "OpenGL ES 2",
      gpuContext: "ANGLE D3D11",
      frameTransport: this.diagnostics.presentationMode === "cpu-readback"
        ? "viewport-sized GL_RGBA/GL_UNSIGNED_BYTE CPU readback over IPC (up to 1080p)"
        : "viewport-sized BGRA shared textures (up to 3840x2160)",
      outputSize: this.outputSize,
      texturePoolSize: 3,
      presenter: this.diagnostics.presentationMode === "cpu-readback"
        ? "IPC Uint8Array to ImageData on a 2D canvas"
        : "Electron sharedTexture to ImageBitmapRenderingContext",
      videoSync: "audio",
      interpolation: false,
      deinterlace: false,
      hwdecCodecs: "h264,vc1,hevc,vp8,vp9,av1,prores,prores_raw,ffv1,dpx",
      vdLavc: { threads: 0, directRendering: "auto", framedrop: "nonref" },
      mpvD3d11VideoOutputOptions: "not active; vo=libmpv uses the external ANGLE/OpenGL render context",
      vulkan: "disabled in the controlled mpv build",
      nvdec: "not advertised by the controlled mpv/FFmpeg build",
    });
    this.collectDiagnostics();
    this.diagnosticsTimer ??= setInterval(() => this.collectDiagnostics(), DIAGNOSTIC_POLL_INTERVAL_MS);
  }

  private stopDiagnostics(): void {
    if (this.diagnosticsTimer) clearInterval(this.diagnosticsTimer);
    this.diagnosticsTimer = null;
    this.diagnosticPollCount = 0;
    this.lastDiagnosticSignature = "";
  }

  private collectDiagnostics(): void {
    const producer = this.producer;
    if (!producer) return;
    let events: NativeDiagnosticEvent[] = [];
    try { events = producer.drainDiagnostics(); } catch { /* Collection must not disturb playback. */ }
    if (!this.stopped && !this.resizing) this.rtxVideo?.update(events, this.outputSize.width, this.outputSize.height);
    if (!this.diagnosticLog) return;
    const properties = Object.fromEntries(diagnosticProperties.map((name) => {
      try { return [name, producer.getProperty(name)]; } catch { return [name, null]; }
    }));
    for (const event of events) this.diagnosticLog.write(event.kind, event);
    let stats: NativeStats | null = null;
    try { stats = producer.getStats(); } catch { /* The next poll will retry. */ }
    const configuration = {
      videoCodec: properties["video-codec"],
      videoCodecName: properties["video-codec-name"],
      videoFormat: properties["video-format"],
      videoParams: properties["video-params"],
      decoderParams: properties["video-dec-params"],
      outputParams: properties["video-out-params"],
      containerFps: properties["container-fps"],
      estimatedFps: properties["estimated-vf-fps"],
      displayFps: properties["display-fps"],
      deinterlace: properties.deinterlace,
      configuredHwdec: properties.hwdec,
      activeHwdec: properties["hwdec-current"],
      hwdecCodecs: properties["hwdec-codecs"],
      activeVo: properties["current-vo"],
      gpuApi: properties["gpu-api"],
      gpuContext: properties["gpu-context"],
      videoSync: properties["video-sync"],
      interpolation: properties.interpolation,
      vdLavcThreads: properties["vd-lavc-threads"],
      vdLavcDirectRendering: properties["vd-lavc-dr"],
      vdLavcFramedrop: properties["vd-lavc-framedrop"],
    };
    const signature = JSON.stringify(configuration);
    if (signature !== this.lastDiagnosticSignature) {
      this.lastDiagnosticSignature = signature;
      this.diagnosticLog.write("video-state-change", configuration);
    }
    this.diagnosticPollCount += 1;
    if (this.diagnosticPollCount % DIAGNOSTIC_COUNTER_INTERVAL === 0) {
      this.diagnosticLog.write("frame-counters", {
        decoderDroppedFrames: properties["decoder-frame-drop-count"],
        frameDropCount: properties["frame-drop-count"],
        videoOutputDroppedFrames: properties["vo-drop-frame-count"],
        mistimedFrames: properties["mistimed-frame-count"],
        sharedTextureTransport: stats,
      });
    }
  }

  private releasePendingCpuFrame(sequence: number): void {
    const pending = this.awaitingCpuFrameRelease;
    if (!pending || pending.sequence !== sequence) return;
    this.awaitingCpuFrameRelease = null;
    try { this.producer?.releaseFrame(pending.slot, pending.sequence); } catch { /* Release is best-effort during shutdown. */ }
  }

  private logSharedTextureSlotLifecycle(
    event: SharedTextureSlotLifecycleEvent,
    state: { slot: number; sequence: number; surfaceGeneration: number; allReferencesReleased: boolean },
  ): void {
    this.diagnosticLog?.write(`texture-${event}`, {
      slot: state.slot,
      sequence: state.sequence,
      surfaceGeneration: state.surfaceGeneration,
      allReferencesReleased: state.allReferencesReleased,
    });
  }

  private textureLifecycleViolation(code: string, details: Record<string, unknown>): void {
    this.diagnosticLog?.write("texture-lifecycle-violation", { code, ...details });
    console.error(`[Seeing Stone] ${code}`, details);
    this.fail("LIBMPV_TEXTURE_LIFETIME_VIOLATION");
  }

  private fail(code: string): void {
    const generation = this.generation;
    if (!generation || this.stopped) return;
    if (this.pendingOpen) {
      clearTimeout(this.pendingOpen.timer);
      const pending = this.pendingOpen;
      this.pendingOpen = null;
      pending.reject(new AppError(code, "The experimental player could not present video.", 503));
    } else {
      this.sink?.event(generation, { kind: "error", code });
    }
  }

  private stopCurrent(): Promise<void> {
    if (this.stopping) return this.stopping;
    const stopping = this.performStopCurrent().finally(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    this.stopping = stopping;
    return stopping;
  }

  private async performStopCurrent(): Promise<void> {
    this.stopped = true;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    this.rtxVideo?.detach();
    this.pumping = null;
    const producer = this.producer;
    if (producer && this.diagnosticLog) {
      this.collectDiagnostics();
      let finalStats: NativeStats | null = null;
      try { finalStats = producer.getStats(); } catch { /* Best-effort final diagnostic snapshot. */ }
      this.diagnosticLog.write("session-stop", { sharedTextureTransport: finalStats });
    }
    this.stopDiagnostics();
    if (producer) {
      // Audio must stop independently of renderer responsiveness or shared-
      // texture reference release. Texture cleanup may remain bounded and
      // conservative without allowing orphaned playback to continue.
      try { producer.command(["set", "pause", "yes"]); } catch { /* Best effort before the stronger stop command. */ }
      try { producer.command(["stop"]); } catch { /* Producer destruction remains the final fallback. */ }
      producer.setSuspended(true);
    }
    this.presenterReady = false;
    if (this.presenterRecoveryTimer) clearTimeout(this.presenterRecoveryTimer);
    this.presenterRecoveryTimer = null;
    if (this.awaitingCpuFrameRelease) this.releasePendingCpuFrame(this.awaitingCpuFrameRelease.sequence);
    this.awaitingPresentedSequence = null;
    if (this.presentationTimer) clearTimeout(this.presentationTimer);
    this.presentationTimer = null;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
    if (this.pendingOpen) {
      clearTimeout(this.pendingOpen.timer);
      const pending = this.pendingOpen;
      this.pendingOpen = null;
      pending.reject(new AppError("PLAYBACK_CANCELLED", "Playback was cancelled.", 409));
    }
    if (!this.window.isDestroyed()) this.window.webContents.send(LIBMPV_PRESENTER_IPC.stop);
    this.producer = null;
    if (producer) {
      const deadline = Date.now() + TEXTURE_RELEASE_TIMEOUT_MS;
      while (producer.getStats().outstandingFrames > 0 && Date.now() < deadline) await delay(25);
      const outstandingFrames = producer.getStats().outstandingFrames;
      if (outstandingFrames > 0 || this.sharedTextureSlots.pendingCount > 0) {
        this.diagnosticLog?.write("texture-release-timeout", {
          outstandingFrames,
          trackedSlots: this.sharedTextureSlots.pendingCount,
        });
      }
      producer.destroy();
    }
    this.sharedTextureSlots.discardAll();
    this.generation = null;
    this.lastTransferredSequence = 0;
    await this.diagnosticLog?.flush();
  }
}
