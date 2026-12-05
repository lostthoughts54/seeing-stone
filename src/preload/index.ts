import { contextBridge, ipcRenderer, sharedTexture, type SharedTextureImported } from "electron";
import { featureIpc, type FeatureInput, type FeatureState } from "../shared/playerFeatures";
import { IPTV_IPC, IPTV_RECORDING_CHANGED, type IptvAccountBridge, type IptvRecordingUpdate } from "../shared/iptv";
import { SPORTS_IPC, type SportsBridge } from "../shared/sports";
import {
  IPC,
  type ArtworkInput,
  type BufferingPolicyPreferenceInput,
  type BrowseInput,
  type BrowsePage,
  type CleanMachineDiagnosticActionResult,
  type CleanMachineDiagnostics,
  type DiscoveredServer,
  type DownloadIdInput,
  type DownloadKeepInput,
  type DownloadLocationSummary,
  type DownloadStorageSummary,
  type DownloadBulkResult,
  type DownloadStartInput,
  type DownloadSummary,
  type EpisodesInput,
  type HomePayload,
  type ItemIdInput,
  type JellyfinBridge,
  type LibraryItemsInput,
  type LibraryFilterOptionsInput,
  type FilterChoicePage,
  type LibrarySummary,
  type LiveTvCancelScheduleInput,
  type LiveTvCreateRecordingInput,
  type LiveTvCurrentRecording,
  type LiveTvDeleteRecordingInput,
  type LiveTvGuide,
  type LiveTvGuideInput,
  type LiveTvProgramSearch,
  type LiveTvProgramSearchInput,
  type LiveTvPageInput,
  type LiveTvPlaybackInput,
  type LiveTvRecording,
  type LiveTvSeriesTimer,
  type LiveTvStatus,
  type LiveTvTimer,
  type LiveTvUpdateScheduleInput,
  type LoginInput,
  type MediaItem,
  type MediaVersion,
  type MovieVersionsInput,
  type PersonMediaResult,
  type MediaSourceCapabilities,
  type OpenSourceLicenseInventory,
  type OfflinePlayableSummary,
  type PlaybackIdInput,
  type PlaybackMediaSegmentsResult,
  type PlaybackFullscreenInput,
  type PlaybackPauseInput,
  type PlaybackRateInput,
  type PlaybackSeekInput,
  type PlaybackStartInput,
  type PlaybackStartResult,
  type PlaybackState,
  type PlaybackTrackInput,
  type PlaybackViewportInput,
  type PlaybackVolumeInput,
  type TrickplayManifest,
  type TrickplaySpriteInput,
  type PlaybackAdapterPreference,
  type RtxVideoPreference,
  type PlaybackAdapterPreferenceInput,
  type RpcResult,
  type SafeSession,
  type SoloSessionDiagnostics,
  type TrailerOpenResult,
  type TrailerOpenInput,
  type SearchInput,
  type ServerConnection,
  type ServerUrlInput,
  type SmartDownloadFollowInput,
  type SmartDownloadsState,
  type SmartDownloadUnfollowInput,
  type SmartDownloadUnfollowResult,
  type WatchedStateInput,
  type WatchedStateResult,
  type UpdateCheckStatus,
  type WatchPartyCreateInput,
  type WatchPartyGroupInput,
  type WatchPartySyncOffsetInput,
  type WatchPartyVisibilityInput,
  type WatchPartyViewState,
  type YouTubeRoomActionInput,
  type YouTubeRoomAdvanceInput,
  type YouTubeRoomCreateInput,
  type YouTubeRoomHandoffInput,
  type YouTubeRoomJoinInput,
  type YouTubeRoomPresenceInput,
  type YouTubeRoomQueueActionInput,
  type YouTubeRoomQueueAddInput,
  type YouTubeRoomTestInput,
  type YouTubeRoomVideoInput,
  type YouTubeRoomViewState,
} from "../shared/contracts";
import type { CompanionSettingsState } from "../shared/companionContracts";

async function invoke<T>(channel: string, input?: unknown): Promise<T> {
  const result = await ipcRenderer.invoke(channel, input) as RpcResult<T>;
  if (!result || typeof result !== "object" || typeof result.ok !== "boolean") throw new Error("The application returned an invalid response.");
  if (!result.ok) {
    // Plain data survives Electron's isolated-world promise bridge intact.
    // Error instances are normalized and lose an assigned application code.
    throw Object.freeze({
      code: result.error.code,
      message: result.error.message,
      retryable: result.error.retryable,
    });
  }
  return result.data;
}

const bridge: JellyfinBridge = {
  application: {
    close: () => invoke<void>(IPC.applicationClose),
  },
  server: {
    discover: () => invoke<DiscoveredServer[]>(IPC.serverDiscover),
    connect: (input: ServerUrlInput) => invoke<ServerConnection>(IPC.serverConnect, input),
  },
  session: {
    login: (input: LoginInput) => invoke<SafeSession>(IPC.sessionLogin, input),
    restore: () => invoke<SafeSession>(IPC.sessionRestore),
    getState: () => invoke<SafeSession>(IPC.sessionGetState),
    logout: () => invoke<SafeSession>(IPC.sessionLogout),
  },
  home: { get: () => invoke<HomePayload>(IPC.homeGet) },
  libraries: {
    list: () => invoke<LibrarySummary[]>(IPC.librariesList),
    getItems: (input: LibraryItemsInput) => invoke<MediaItem[]>(IPC.librariesGetItems, input),
    getFilterOptions: (input: LibraryFilterOptionsInput) => invoke<FilterChoicePage>(IPC.librariesGetFilterOptions, input),
  },
  browse: { get: (input: BrowseInput) => invoke<BrowsePage>(IPC.browseGet, input) },
  people: { getResults: (input: ItemIdInput) => invoke<PersonMediaResult[]>(IPC.peopleGetResults, input) },
  search: { query: (input: SearchInput) => invoke<MediaItem[]>(IPC.searchQuery, input) },
  items: {
    getDetails: (input: ItemIdInput) => invoke<MediaItem>(IPC.itemsGetDetails, input),
    openTrailer: (input: TrailerOpenInput) => invoke<TrailerOpenResult>(IPC.itemsOpenTrailer, input),
    setWatched: (input: WatchedStateInput) => invoke<WatchedStateResult>(IPC.itemsSetWatched, input),
  },
  shows: {
    getSeasons: (input: ItemIdInput) => invoke<MediaItem[]>(IPC.showsGetSeasons, input),
    getEpisodes: (input: EpisodesInput) => invoke<MediaItem[]>(IPC.showsGetEpisodes, input),
  },
  artwork: { getUrl: (input: ArtworkInput) => invoke<string>(IPC.artworkGetUrl, input) },
  playbackFeatures: {
    getMediaSegments: (input: PlaybackIdInput) => invoke<PlaybackMediaSegmentsResult>(IPC.playbackFeaturesGetMediaSegments, input),
    getTrickplayManifest: (input: PlaybackIdInput) => invoke<TrickplayManifest | null>(IPC.playbackFeaturesGetTrickplayManifest, input),
    getTrickplaySpriteUrl: (input: TrickplaySpriteInput) => invoke<string>(IPC.playbackFeaturesGetTrickplaySpriteUrl, input),
  },
  mediaSources: {
    getCapabilities: (input: ItemIdInput) => invoke<MediaSourceCapabilities>(IPC.mediaSourcesGetCapabilities, input),
    getVersions: (input: MovieVersionsInput) => invoke<MediaVersion[]>(IPC.mediaSourcesGetVersions, input),
  },
  liveTv: {
    getStatus: () => invoke<LiveTvStatus>(IPC.liveTvGetStatus),
    getGuide: (input: LiveTvGuideInput) => invoke<LiveTvGuide>(IPC.liveTvGetGuide, input),
    searchPrograms: (input: LiveTvProgramSearchInput) => invoke<LiveTvProgramSearch>(IPC.liveTvSearchPrograms, input),
    getRecordings: (input?: LiveTvPageInput) => invoke<LiveTvRecording[]>(IPC.liveTvGetRecordings, input ?? {}),
    getTimers: () => invoke<LiveTvTimer[]>(IPC.liveTvGetTimers),
    getSeriesTimers: () => invoke<LiveTvSeriesTimer[]>(IPC.liveTvGetSeriesTimers),
    createRecording: (input: LiveTvCreateRecordingInput) => invoke<void>(IPC.liveTvCreateRecording, input),
    recordCurrent: (input: PlaybackIdInput) => invoke<LiveTvCurrentRecording>(IPC.liveTvRecordCurrent, input),
    updateSchedule: (input: LiveTvUpdateScheduleInput) => invoke<void>(IPC.liveTvUpdateSchedule, input),
    cancelSchedule: (input: LiveTvCancelScheduleInput) => invoke<void>(IPC.liveTvCancelSchedule, input),
    deleteRecording: (input: LiveTvDeleteRecordingInput) => invoke<void>(IPC.liveTvDeleteRecording, input),
  },
  downloads: {
    list: () => invoke<DownloadSummary[]>(IPC.downloadsList),
    listOfflinePlayable: () => invoke<OfflinePlayableSummary[]>(IPC.downloadsListOfflinePlayable),
    getLocation: () => invoke<DownloadLocationSummary>(IPC.downloadsGetLocation),
    getStorage: () => invoke<DownloadStorageSummary>(IPC.downloadsGetStorage),
    chooseLocation: () => invoke<DownloadLocationSummary | null>(IPC.downloadsChooseLocation),
    useDefaultLocation: () => invoke<DownloadLocationSummary>(IPC.downloadsUseDefaultLocation),
    openLocation: () => invoke<{ opened: boolean }>(IPC.downloadsOpenLocation),
    start: (input: DownloadStartInput) => invoke<DownloadSummary>(IPC.downloadsStart, input),
    pause: (input: DownloadIdInput) => invoke<DownloadSummary>(IPC.downloadsPause, input),
    resume: (input: DownloadIdInput) => invoke<DownloadSummary>(IPC.downloadsResume, input),
    retry: (input: DownloadIdInput) => invoke<DownloadSummary>(IPC.downloadsRetry, input),
    cancel: (input: DownloadIdInput) => invoke<DownloadSummary>(IPC.downloadsCancel, input),
    delete: (input: DownloadIdInput) => invoke<DownloadSummary>(IPC.downloadsDelete, input),
    setKeep: (input: DownloadKeepInput) => invoke<DownloadSummary>(IPC.downloadsSetKeep, input),
    pauseAll: () => invoke<DownloadBulkResult>(IPC.downloadsPauseAll),
    resumePaused: () => invoke<DownloadBulkResult>(IPC.downloadsResumePaused),
    getWatchedCleanupPreview: () => invoke<{ count: number; bytes: number }>(IPC.downloadsWatchedPreview),
    deleteWatched: () => invoke<DownloadBulkResult>(IPC.downloadsDeleteWatched),
    subscribe: (listener: (downloads: DownloadSummary[]) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, downloads: DownloadSummary[]) => listener(downloads);
      ipcRenderer.on(IPC.downloadsChanged, receive);
      return () => ipcRenderer.removeListener(IPC.downloadsChanged, receive);
    },
  },
  smartDownloads: {
    getState: () => invoke<SmartDownloadsState>(IPC.smartDownloadsGetState),
    follow: (input: SmartDownloadFollowInput) => invoke<SmartDownloadsState>(IPC.smartDownloadsFollow, input),
    setLimit: (input: SmartDownloadFollowInput) => invoke<SmartDownloadsState>(IPC.smartDownloadsSetLimit, input),
    checkNow: () => invoke<SmartDownloadsState>(IPC.smartDownloadsCheckNow),
    unfollow: (input: SmartDownloadUnfollowInput) => invoke<SmartDownloadUnfollowResult>(IPC.smartDownloadsUnfollow, input),
    skip: (input: DownloadIdInput) => invoke<SmartDownloadsState>(IPC.smartDownloadsSkip, input),
    subscribe: (listener: (state: SmartDownloadsState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, state: SmartDownloadsState) => listener(state);
      ipcRenderer.on(IPC.smartDownloadsChanged, receive);
      return () => ipcRenderer.removeListener(IPC.smartDownloadsChanged, receive);
    },
  },
  updates: {
    getState: () => invoke<UpdateCheckStatus>(IPC.updatesGetState),
    check: () => invoke<UpdateCheckStatus>(IPC.updatesCheck),
    install: () => invoke<UpdateCheckStatus>(IPC.updatesInstall),
    defer: () => invoke<UpdateCheckStatus>(IPC.updatesDefer),
    subscribe: (listener: (status: UpdateCheckStatus) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, status: UpdateCheckStatus) => listener(status);
      ipcRenderer.on(IPC.updatesChanged, receive);
      return () => ipcRenderer.removeListener(IPC.updatesChanged, receive);
    },
  },
  playback: {
    start: (input: PlaybackStartInput) => invoke<PlaybackStartResult>(IPC.playbackStart, input),
    startLive: (input: LiveTvPlaybackInput) => invoke<PlaybackStartResult>(IPC.playbackStartLive, input),
    setPaused: (input: PlaybackPauseInput) => invoke<PlaybackState>(IPC.playbackSetPaused, input),
    seek: (input: PlaybackSeekInput) => invoke<PlaybackState>(IPC.playbackSeek, input),
    setRate: (input: PlaybackRateInput) => invoke<PlaybackState>(IPC.playbackSetRate, input),
    setVolume: (input: PlaybackVolumeInput) => invoke<PlaybackState>(IPC.playbackSetVolume, input),
    selectAudio: (input: PlaybackTrackInput) => invoke<PlaybackState>(IPC.playbackSelectAudio, input),
    selectSubtitle: (input: PlaybackTrackInput) => invoke<PlaybackState>(IPC.playbackSelectSubtitle, input),
    setFullscreen: (input: PlaybackFullscreenInput) => invoke<PlaybackState>(IPC.playbackSetFullscreen, input),
    continueNextEpisode: (input: PlaybackIdInput) => invoke<PlaybackState>(IPC.playbackContinueNextEpisode, input),
    cancelNextEpisode: (input: PlaybackIdInput) => invoke<PlaybackState>(IPC.playbackCancelNextEpisode, input),
    stop: (input: PlaybackIdInput) => invoke<PlaybackState>(IPC.playbackStop, input),
    getState: () => invoke<PlaybackState>(IPC.playbackGetState),
    setViewport: (input: PlaybackViewportInput) => invoke<{ embedded: boolean }>(IPC.playbackSetViewport, input),
    getAdapterPreference: () => invoke<PlaybackAdapterPreference>(IPC.playbackGetAdapterPreference),
    getRtxVideoPreference: () => invoke<RtxVideoPreference>(IPC.playbackGetRtxVideoPreference),
    setRtxVideoPreference: (input: { mode: RtxVideoPreference["mode"] }) => invoke<RtxVideoPreference>(IPC.playbackSetRtxVideoPreference, input),
    setAdapterPreference: (input: PlaybackAdapterPreferenceInput) => invoke<PlaybackAdapterPreference>(IPC.playbackSetAdapterPreference, input),
    subscribe: (listener: (state: PlaybackState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, state: PlaybackState) => listener(state);
      ipcRenderer.on(IPC.playbackStateChanged, receive);
      return () => ipcRenderer.removeListener(IPC.playbackStateChanged, receive);
    },
  },
  sessionPanel: {
    getSolo: () => invoke<SoloSessionDiagnostics>(IPC.sessionPanelGetSolo),
    subscribeSolo: (listener: (snapshot: SoloSessionDiagnostics) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, snapshot: SoloSessionDiagnostics) => listener(snapshot);
      ipcRenderer.on(IPC.sessionPanelSoloChanged, receive);
      return () => ipcRenderer.removeListener(IPC.sessionPanelSoloChanged, receive);
    },
  },
  licenses: {
    list: () => invoke<OpenSourceLicenseInventory>(IPC.licensesList),
  },
  diagnostics: {
    getCleanMachine: () => invoke<CleanMachineDiagnostics>(IPC.diagnosticsGetCleanMachine),
    copyCleanMachine: () => invoke<CleanMachineDiagnosticActionResult>(IPC.diagnosticsCopyCleanMachine),
    saveCleanMachine: () => invoke<CleanMachineDiagnosticActionResult>(IPC.diagnosticsSaveCleanMachine),
  },
  companion: {
    getYouTubeSearchSettings: () => invoke(IPC.companionYouTubeSettings),
    setYouTubeApiKey: (input) => invoke(IPC.companionYouTubeSetKey, input),
    getStatus: () => invoke<CompanionSettingsState>(IPC.companionGetStatus),
    setEnabled: (input) => invoke<CompanionSettingsState>(IPC.companionSetEnabled, input),
    selectNetwork: (input) => invoke<CompanionSettingsState>(IPC.companionSelectNetwork, input),
    beginPairing: () => invoke<CompanionSettingsState>(IPC.companionBeginPairing),
    cancelPairing: () => invoke<CompanionSettingsState>(IPC.companionCancelPairing),
    renameDevice: (input) => invoke<CompanionSettingsState>(IPC.companionRenameDevice, input),
    revokeDevice: (input) => invoke<CompanionSettingsState>(IPC.companionRevokeDevice, input),
    regeneratePort: (input) => invoke(IPC.companionRegeneratePort, input),
    subscribe: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, state: CompanionSettingsState) => listener(state);
      ipcRenderer.on(IPC.companionChanged, receive);
      return () => ipcRenderer.removeListener(IPC.companionChanged, receive);
    },
  },
  watchParties: {
    getState: () => invoke<WatchPartyViewState>(IPC.watchPartiesGetState),
    list: () => invoke<WatchPartyViewState>(IPC.watchPartiesList),
    create: (input: WatchPartyCreateInput) => invoke<WatchPartyViewState>(IPC.watchPartiesCreate, input),
    join: (input: WatchPartyGroupInput) => invoke<WatchPartyViewState>(IPC.watchPartiesJoin, input),
    leave: () => invoke<WatchPartyViewState>(IPC.watchPartiesLeave),
    wait: () => invoke<WatchPartyViewState>(IPC.watchPartiesWait),
    continue: () => invoke<WatchPartyViewState>(IPC.watchPartiesContinue),
    resync: () => invoke<WatchPartyViewState>(IPC.watchPartiesResync),
    retryPreparation: () => invoke<WatchPartyViewState>(IPC.watchPartiesRetryPreparation),
    setLocalSyncOffset: (input: WatchPartySyncOffsetInput) => invoke<WatchPartyViewState>(IPC.watchPartiesSetLocalSyncOffset, input),
    setBufferingPolicy: (input: BufferingPolicyPreferenceInput) => invoke<WatchPartyViewState>(IPC.watchPartiesSetBufferingPolicy, input),
    setVisible: (input: WatchPartyVisibilityInput) => invoke<WatchPartyViewState>(IPC.watchPartiesSetVisible, input),
    subscribe: (listener: (state: WatchPartyViewState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, state: WatchPartyViewState) => listener(state);
      ipcRenderer.on(IPC.watchPartiesChanged, receive);
      return () => ipcRenderer.removeListener(IPC.watchPartiesChanged, receive);
    },
  },
  playerFeatures: {
    command: (input: FeatureInput) => invoke<FeatureState>(featureIpc.command, input),
    subscribe: (listener: (state: FeatureState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, state: FeatureState) => listener(state);
      ipcRenderer.on(featureIpc.changed, receive);
      return () => ipcRenderer.removeListener(featureIpc.changed, receive);
    },
  },
  youtubeRooms: {
    getState: () => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsGetState),
    testAlone: (input: YouTubeRoomTestInput) => invoke<TrailerOpenResult>(IPC.youtubeRoomsTestAlone, input),
    create: (input: YouTubeRoomCreateInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsCreate, input),
    join: (input: YouTubeRoomJoinInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsJoin, input),
    leave: () => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsLeave),
    setVideo: (input: YouTubeRoomVideoInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsSetVideo, input),
    addToQueue: (input: YouTubeRoomQueueAddInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsAddToQueue, input),
    queueAction: (input: YouTubeRoomQueueActionInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsQueueAction, input),
    advance: (input: YouTubeRoomAdvanceInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsAdvance, input),
    handoff: (input: YouTubeRoomHandoffInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsHandoff, input),
    action: (input: YouTubeRoomActionInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsAction, input),
    presence: (input: YouTubeRoomPresenceInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsPresence, input),
    setVisible: (input: WatchPartyVisibilityInput) => invoke<YouTubeRoomViewState>(IPC.youtubeRoomsSetVisible, input),
    subscribe: (listener: (state: YouTubeRoomViewState) => void) => {
      const receive = (_event: Electron.IpcRendererEvent, state: YouTubeRoomViewState) => listener(state);
      ipcRenderer.on(IPC.youtubeRoomsChanged, receive);
      return () => ipcRenderer.removeListener(IPC.youtubeRoomsChanged, receive);
    },
  },
};

for (const value of Object.values(bridge)) Object.freeze(value);
Object.freeze(bridge);

contextBridge.exposeInMainWorld("jellyfin", bridge);
const iptvBridge: IptvAccountBridge = {
  series: (input) => invoke(IPTV_IPC.series, input),
  play: (input) => invoke(IPTV_IPC.play, input), schedule: (input) => invoke(IPTV_IPC.schedule, input), poster: (input) => invoke(IPTV_IPC.poster, input), favourite: (input) => invoke(IPTV_IPC.favourite, input),
  setup: (input) => invoke(IPTV_IPC.setup, input), list: () => invoke(IPTV_IPC.list),
  remove: (input) => invoke(IPTV_IPC.remove, input), refresh: (input) => invoke(IPTV_IPC.refresh, input),
  catalogue: (input) => invoke(IPTV_IPC.catalogue, input), groups: (input) => invoke(IPTV_IPC.groups, input),
  startRecording: (input) => invoke(IPTV_IPC.startRecording, input),
  stopRecording: () => invoke(IPTV_IPC.stopRecording),
  createRecordingSchedule: (input) => invoke(IPTV_IPC.createRecordingSchedule, input),
  listRecordingSchedules: () => invoke(IPTV_IPC.listRecordingSchedules),
  cancelRecordingSchedule: (input) => invoke(IPTV_IPC.cancelRecordingSchedule, input),
  openRecordingFolder: (input) => invoke(IPTV_IPC.openRecordingFolder, input),
  onRecordingChanged: (listener) => {
    const receive = (_event: unknown, update: IptvRecordingUpdate) => listener(update);
    ipcRenderer.on(IPTV_RECORDING_CHANGED, receive);
    return () => ipcRenderer.removeListener(IPTV_RECORDING_CHANGED, receive);
  },
};
contextBridge.exposeInMainWorld("iptv", iptvBridge);

const sportsBridge: SportsBridge = {
  importSchedule: (input) => invoke(SPORTS_IPC.importSchedule, input),
  getSchedule: (input) => invoke(SPORTS_IPC.schedule, input),
  updateSettings: (input) => invoke(SPORTS_IPC.settings, input),
  openFeedWebsite: (input) => invoke(SPORTS_IPC.openFeedWebsite, input),
  find: (input) => invoke(SPORTS_IPC.find, input),
  verify: (input) => invoke(SPORTS_IPC.verify, input),
  tune: (input) => invoke(SPORTS_IPC.tune, input),
  planRecording: (input) => invoke(SPORTS_IPC.planRecording, input),
  scheduleRecording: (input) => invoke(SPORTS_IPC.scheduleRecording, input),
};
contextBridge.exposeInMainWorld("sports", Object.freeze(sportsBridge));

// Private libmpv presentation transport. Nothing from this receiver is exposed
// through contextBridge: native handles, frames, paths, and source details stay
// inside Electron's isolated preload world.
const libmpvPresenterIpc = Object.freeze({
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

let libmpvSurfaceGeneration = 0;
let libmpvSurface: HTMLCanvasElement | null = null;
let libmpvSurfaceContext: ImageBitmapRenderingContext | null = null;
let libmpvCpuSurfaceContext: CanvasRenderingContext2D | null = null;
let libmpvCpuSourceSurface: HTMLCanvasElement | null = null;
let libmpvCpuSourceContext: CanvasRenderingContext2D | null = null;
let libmpvCpuImageData: ImageData | null = null;
let libmpvBackSurface: HTMLCanvasElement | null = null;
let libmpvBackSurfaceContext: ImageBitmapRenderingContext | null = null;
interface LibMpvRetainedTexture {
  imported: SharedTextureImported;
  sequence: number;
  surfaceGeneration: number;
  released: boolean;
}
const libmpvSurfaceTextures = new Map<HTMLCanvasElement, LibMpvRetainedTexture>();
let libmpvResizeObserver: ResizeObserver | null = null;
let libmpvStopped = true;
let libmpvLastAcceptedSequence = 0;
let libmpvPresentationMechanism = "image-bitmap-renderer";
let libmpvTextureLifecycleLogging = false;
let libmpvRecoveryRequested = false;

function requestLibMpvPresenterRecovery(reason: string): void {
  if (libmpvStopped || libmpvRecoveryRequested || libmpvSurfaceGeneration <= 0) return;
  libmpvRecoveryRequested = true;
  // Stop accepting frames for the damaged canvas immediately. Main keeps the
  // native producer and audio alive, then starts a fresh surface generation.
  libmpvStopped = true;
  ipcRenderer.send(libmpvPresenterIpc.recover, {
    surfaceGeneration: libmpvSurfaceGeneration,
    reason,
  });
}

function reportLibMpvTextureLifecycle(
  phase: string,
  texture: Pick<LibMpvRetainedTexture, "imported" | "sequence" | "surfaceGeneration">,
  details: Record<string, unknown> = {},
): void {
  if (!libmpvTextureLifecycleLogging) return;
  ipcRenderer.send(libmpvPresenterIpc.textureLifecycle, {
    phase,
    sequence: texture.sequence,
    surfaceGeneration: texture.surfaceGeneration,
    textureId: texture.imported.textureId,
    ...details,
  });
}

function releaseLibMpvTexture(texture: LibMpvRetainedTexture, reason: string): void {
  if (texture.released) throw new Error(`LIBMPV_RENDERER_TEXTURE_RELEASED_TWICE:${texture.sequence}`);
  texture.released = true;
  reportLibMpvTextureLifecycle("renderer-release-requested", texture, { reason });
  // The managed release also removes Electron's main-process reference. Calling
  // subtle.release directly bypasses that bookkeeping and leaks every imported
  // shared texture, even when its renderer GPU completion callback fires.
  texture.imported.release();
}

async function playerViewport(): Promise<HTMLElement> {
  const existing = document.getElementById("playerViewport");
  if (existing) return existing;
  await new Promise<void>((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }));
  const viewport = document.getElementById("playerViewport");
  if (!viewport) throw new Error("PLAYER_VIEWPORT_UNAVAILABLE");
  return viewport;
}

function stopLibMpvPresenter(): void {
  libmpvStopped = true;
  libmpvRecoveryRequested = false;
  libmpvLastAcceptedSequence = 0;
  libmpvResizeObserver?.disconnect();
  libmpvResizeObserver = null;
  // Detach bitmap references before releasing their imports, including when a
  // fullscreen transition replaces these canvases without overwriting them.
  for (const context of [libmpvSurfaceContext, libmpvBackSurfaceContext]) {
    try { context?.transferFromImageBitmap(null); } catch { /* A lost canvas must not prevent texture cleanup. */ }
  }
  for (const texture of libmpvSurfaceTextures.values()) releaseLibMpvTexture(texture, "presenter-stop");
  libmpvSurfaceTextures.clear();
  libmpvSurfaceContext = null;
  libmpvCpuSurfaceContext = null;
  libmpvCpuSourceContext = null;
  libmpvCpuImageData = null;
  libmpvBackSurfaceContext = null;
  libmpvSurface?.remove();
  libmpvBackSurface?.remove();
  libmpvSurface = null;
  libmpvCpuSourceSurface = null;
  libmpvBackSurface = null;
  libmpvPresentationMechanism = "image-bitmap-renderer";
  libmpvTextureLifecycleLogging = false;
}

async function startLibMpvPresenter(input: unknown): Promise<void> {
  stopLibMpvPresenter();
  if (!input || typeof input !== "object") throw new Error("PRESENTER_INPUT_INVALID");
  const generation = (input as Record<string, unknown>).surfaceGeneration;
  if (!Number.isSafeInteger(generation) || Number(generation) <= 0) throw new Error("PRESENTER_GENERATION_INVALID");
  const mechanism = (input as Record<string, unknown>).mechanism === "cpu-readback-canvas"
    ? "cpu-readback-canvas"
    : "image-bitmap-renderer";
  libmpvTextureLifecycleLogging = (input as Record<string, unknown>).textureLifecycleLogging === true;
  const viewport = await playerViewport();
  const baseSurfaceStyle = (surface: HTMLCanvasElement, zIndex: number): void => {
    Object.assign(surface.style, {
      position: "absolute",
      inset: "0",
      zIndex: String(zIndex),
      width: "100%",
      height: "100%",
      background: "#020207",
      display: "block",
      contain: "strict",
      pointerEvents: "none",
      transform: "scaleY(-1)",
      transformOrigin: "center",
      willChange: "transform",
    });
  };
  const createSurface = (id: string, zIndex: number): { surface: HTMLCanvasElement; context: ImageBitmapRenderingContext } => {
    const surface = document.createElement("canvas");
    surface.id = id;
    surface.setAttribute("aria-hidden", "true");
    baseSurfaceStyle(surface, zIndex);
    const context = surface.getContext("bitmaprenderer");
    if (!context) throw new Error("GPU_PRESENTER_UNAVAILABLE");
    const recover = (event: Event): void => {
      if (event.cancelable) event.preventDefault();
      requestLibMpvPresenterRecovery("canvas-context-lost");
    };
    surface.addEventListener("contextlost", recover);
    surface.addEventListener("webglcontextlost", recover);
    return { surface, context };
  };
  const createCpuSurface = (): { surface: HTMLCanvasElement; context: CanvasRenderingContext2D } => {
    const surface = document.createElement("canvas");
    surface.id = "libmpvVideoSurface";
    surface.setAttribute("aria-hidden", "true");
    baseSurfaceStyle(surface, 1);
    const context = surface.getContext("2d", { alpha: false });
    if (!context) throw new Error("CPU_PRESENTER_UNAVAILABLE");
    return { surface, context };
  };
  const front = mechanism === "cpu-readback-canvas" ? null : createSurface("libmpvVideoSurface", 1);
  const back = mechanism === "cpu-readback-canvas" ? null : createSurface("libmpvVideoSurfaceBack", 0);
  const cpu = mechanism === "cpu-readback-canvas" ? createCpuSurface() : null;
  const resize = (): void => {
    // Main owns the physical output size. CSS stretches the previous frame
    // during a drag; only a committed native resize changes backing storage.
    const record = input as Record<string, unknown>;
    const width = Math.max(16, Math.min(3840, Number(record.width) || 1920));
    const height = Math.max(16, Math.min(2160, Number(record.height) || 1080));
    // Assigning either canvas dimension clears the bitmap. ResizeObserver can
    // report an unchanged box after insertion, so only resize when necessary.
    for (const surface of [front?.surface, back?.surface, cpu?.surface]) {
      if (!surface) continue;
      if (surface.width !== width) surface.width = width;
      if (surface.height !== height) surface.height = height;
    }
  };
  libmpvResizeObserver = new ResizeObserver(resize);
  libmpvResizeObserver.observe(viewport);
  resize();
  if (cpu) viewport.append(cpu.surface);
  else if (front && back) viewport.append(front.surface, back.surface);
  libmpvSurfaceGeneration = Number(generation);
  libmpvLastAcceptedSequence = 0;
  libmpvSurface = cpu?.surface ?? front?.surface ?? null;
  libmpvSurfaceContext = front?.context ?? null;
  libmpvCpuSurfaceContext = cpu?.context ?? null;
  libmpvCpuSourceSurface = mechanism === "cpu-readback-canvas" ? document.createElement("canvas") : null;
  libmpvCpuSourceContext = libmpvCpuSourceSurface?.getContext("2d", { alpha: false }) ?? null;
  libmpvBackSurface = back?.surface ?? null;
  libmpvBackSurfaceContext = back?.context ?? null;
  libmpvPresentationMechanism = mechanism;
  libmpvRecoveryRequested = false;
  libmpvStopped = false;
  ipcRenderer.send(libmpvPresenterIpc.ready, {
    surfaceGeneration: libmpvSurfaceGeneration,
    mechanism,
    deviceScaleFactor: window.devicePixelRatio,
  });
}

sharedTexture?.setSharedTextureReceiver(async ({ importedSharedTexture }, metadata: unknown) => {
  let frame: VideoFrame | null = null;
  let retainedForSurface = false;
  let receivedTexture: LibMpvRetainedTexture | null = null;
  try {
    const record = metadata && typeof metadata === "object" ? metadata as Record<string, unknown> : null;
    const sequence = record?.sequence;
    const receivedGeneration = Number(record?.surfaceGeneration);
    if (Number.isSafeInteger(sequence) && Number.isSafeInteger(receivedGeneration)) {
      receivedTexture = {
        imported: importedSharedTexture,
        sequence: Number(sequence),
        surfaceGeneration: receivedGeneration,
        released: false,
      };
      reportLibMpvTextureLifecycle("renderer-receipt", receivedTexture);
    }
    if (libmpvStopped || !record || record.surfaceGeneration !== libmpvSurfaceGeneration
      || !Number.isSafeInteger(sequence) || Number(sequence) <= libmpvLastAcceptedSequence
      || !libmpvSurfaceContext || !libmpvSurface || !libmpvBackSurfaceContext || !libmpvBackSurface) return;
    const acceptedSequence = Number(sequence);
    const acceptedGeneration = libmpvSurfaceGeneration;
    const backSurface = libmpvBackSurface;
    const backSurfaceContext = libmpvBackSurfaceContext;
    libmpvLastAcceptedSequence = acceptedSequence;
    frame = importedSharedTexture.getVideoFrame();
    reportLibMpvTextureLifecycle("video-frame-created", receivedTexture!);
    const bitmap = await createImageBitmap(frame);
    if (libmpvStopped || acceptedGeneration !== libmpvSurfaceGeneration
      || acceptedSequence !== libmpvLastAcceptedSequence
      || backSurface !== libmpvBackSurface || backSurfaceContext !== libmpvBackSurfaceContext) {
      bitmap.close();
      return;
    }
    const displacedTexture = libmpvSurfaceTextures.get(backSurface) ?? null;
    backSurfaceContext.transferFromImageBitmap(bitmap);
    libmpvSurfaceTextures.set(backSurface, receivedTexture!);
    retainedForSurface = true;
    // Keep both video buffers permanently below the renderer controls. The
    // previous monotonically increasing layer eventually covered every HTML
    // overlay after only a few frames.
    libmpvSurface.style.zIndex = "1";
    libmpvBackSurface.style.zIndex = "2";
    [libmpvSurface, libmpvBackSurface] = [libmpvBackSurface, libmpvSurface];
    [libmpvSurfaceContext, libmpvBackSurfaceContext] = [libmpvBackSurfaceContext, libmpvSurfaceContext];
    ipcRenderer.send(libmpvPresenterIpc.presented, {
      surfaceGeneration: libmpvSurfaceGeneration,
      sequence: acceptedSequence,
    });
    if (displacedTexture) releaseLibMpvTexture(displacedTexture, "canvas-overwritten");
  } catch {
    requestLibMpvPresenterRecovery("shared-texture-presentation-failed");
  } finally {
    if (frame) {
      frame.close();
      if (receivedTexture) reportLibMpvTextureLifecycle("video-frame-closed", receivedTexture);
    }
    if (!retainedForSurface) {
      if (receivedTexture) releaseLibMpvTexture(receivedTexture, "frame-not-retained");
      else importedSharedTexture.release();
    }
  }
});

ipcRenderer.on(libmpvPresenterIpc.cpuFrame, (_event, input: unknown) => {
  const started = performance.now();
  try {
    const record = input && typeof input === "object" ? input as Record<string, unknown> : null;
    const sequence = record?.sequence;
    const width = record?.width;
    const height = record?.height;
    const pixels = record?.pixels;
    if (libmpvStopped || libmpvPresentationMechanism !== "cpu-readback-canvas" || !record
      || record.surfaceGeneration !== libmpvSurfaceGeneration
      || !Number.isSafeInteger(sequence) || Number(sequence) <= libmpvLastAcceptedSequence
      || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || Number(width) <= 0 || Number(height) <= 0
      || !(pixels instanceof Uint8Array)
      || !libmpvSurface || !libmpvCpuSurfaceContext || !libmpvCpuSourceSurface || !libmpvCpuSourceContext) return;
    const acceptedSequence = Number(sequence);
    const sourceWidth = Number(width);
    const sourceHeight = Number(height);
    const expectedBytes = sourceWidth * sourceHeight * 4;
    if (pixels.byteLength !== expectedBytes || record.pixelFormat !== "rgba") throw new Error("CPU_FRAME_INVALID");
    libmpvLastAcceptedSequence = acceptedSequence;
    if (libmpvCpuSourceSurface.width !== sourceWidth) libmpvCpuSourceSurface.width = sourceWidth;
    if (libmpvCpuSourceSurface.height !== sourceHeight) libmpvCpuSourceSurface.height = sourceHeight;
    if (!libmpvCpuImageData || libmpvCpuImageData.width !== sourceWidth || libmpvCpuImageData.height !== sourceHeight) {
      libmpvCpuImageData = libmpvCpuSourceContext.createImageData(sourceWidth, sourceHeight);
    }
    libmpvCpuImageData.data.set(pixels);
    libmpvCpuSourceContext.putImageData(libmpvCpuImageData, 0, 0);

    const outputWidth = libmpvSurface.width;
    const outputHeight = libmpvSurface.height;
    const scale = Math.min(outputWidth / sourceWidth, outputHeight / sourceHeight);
    const drawWidth = Math.max(1, Math.round(sourceWidth * scale));
    const drawHeight = Math.max(1, Math.round(sourceHeight * scale));
    const drawX = Math.floor((outputWidth - drawWidth) / 2);
    const drawY = Math.floor((outputHeight - drawHeight) / 2);
    libmpvCpuSurfaceContext.setTransform(1, 0, 0, 1, 0, 0);
    libmpvCpuSurfaceContext.fillStyle = "#020207";
    libmpvCpuSurfaceContext.fillRect(0, 0, outputWidth, outputHeight);
    libmpvCpuSurfaceContext.imageSmoothingEnabled = true;
    libmpvCpuSurfaceContext.drawImage(libmpvCpuSourceSurface, drawX, drawY, drawWidth, drawHeight);
    ipcRenderer.send(libmpvPresenterIpc.presented, {
      surfaceGeneration: libmpvSurfaceGeneration,
      sequence: acceptedSequence,
      durationMilliseconds: performance.now() - started,
    });
  } catch {
    ipcRenderer.send(libmpvPresenterIpc.error, {
      surfaceGeneration: input && typeof input === "object" ? (input as Record<string, unknown>).surfaceGeneration : null,
      code: "CPU_PRESENTATION_FAILED",
    });
  }
});

ipcRenderer.on(libmpvPresenterIpc.start, (_event, input) => {
  void startLibMpvPresenter(input).catch((error) => {
    ipcRenderer.send(libmpvPresenterIpc.error, {
      surfaceGeneration: input && typeof input === "object" ? (input as Record<string, unknown>).surfaceGeneration : null,
      code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "PRESENTER_INITIALIZATION_FAILED",
    });
  });
});
ipcRenderer.on(libmpvPresenterIpc.stop, () => stopLibMpvPresenter());
ipcRenderer.on(libmpvPresenterIpc.viewportRefresh, () => window.dispatchEvent(new Event("resize")));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !libmpvStopped) requestLibMpvPresenterRecovery("document-visible");
});
window.addEventListener("beforeunload", () => stopLibMpvPresenter(), { once: true });
ipcRenderer.send(libmpvPresenterIpc.listenerReady);
