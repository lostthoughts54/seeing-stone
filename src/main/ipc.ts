import { app, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { SPORTS_IPC, sportsCandidateSchema, sportsFeedWebsiteSchema, sportsFindSchema, sportsImportSchema, sportsRecordingSchema, sportsScheduleRequestSchema, sportsScheduleSettingsSchema } from "../shared/sports";
import { SportsHubService } from "./services/sportsHub";
import type { SportsScheduleService } from "./services/sportsSchedule";
import {
  IPC,
  type CleanMachineDiagnosticActionResult,
  type CleanMachineDiagnostics,
  type DownloadLocationSummary,
  type OpenSourceLicenseInventory,
  type RpcResult,
  type SoloSessionDiagnostics,
  type UpdateCheckStatus,
} from "../shared/contracts";
import {
  artworkSchema,
  downloadIdSchema,
  downloadKeepSchema,
  downloadStartSchema,
  emptySchema,
  episodesSchema,
  itemIdSchema,
  libraryItemsSchema,
  libraryFilterOptionsSchema,
  browseSchema,
  liveTvCancelScheduleSchema,
  liveTvCreateRecordingSchema,
  liveTvDeleteRecordingSchema,
  liveTvGuideSchema,
  liveTvProgramSearchSchema,
  liveTvPageSchema,
  liveTvPlaybackSchema,
  liveTvUpdateScheduleSchema,
  loginSchema,
  movieVersionsSchema,
  playbackFullscreenSchema,
  playbackIdSchema,
  playbackPauseSchema,
  playbackRateSchema,
  playbackSeekSchema,
  playbackStartSchema,
  playbackTrackSchema,
  playbackViewportSchema,
  playbackVolumeSchema,
  trickplaySpriteSchema,
  playbackAdapterPreferenceSchema,
  bufferingPolicyPreferenceSchema,
  searchSchema,
  serverUrlSchema,
  smartDownloadFollowSchema,
  smartDownloadUnfollowSchema,
  trailerOpenSchema,
  watchedStateSchema,
  watchPartyCreateSchema,
  watchPartyGroupSchema,
  watchPartySyncOffsetSchema,
  watchPartyVisibilitySchema,
  youtubeRoomActionSchema,
  youtubeRoomAdvanceSchema,
  youtubeRoomCreateSchema,
  youtubeRoomHandoffSchema,
  youtubeRoomJoinSchema,
  youtubeRoomPresenceSchema,
  youtubeRoomQueueActionSchema,
  youtubeRoomQueueAddSchema,
  youtubeRoomVideoSchema,
} from "../shared/schemas";
import type { ArtworkService } from "./services/artwork";
import type { DownloadManager } from "./services/downloadManager";
import type { OfflineSynchronizationService } from "./services/offlineSynchronization";
import { AppError, toPublicError } from "./services/errors";
import type { JellyfinApi } from "./services/jellyfinApi";
import type { PlayerController } from "./services/playerController";
import type { VideoViewport } from "./services/embeddedVideoHost";
import type { PlayerPreferencesService } from "./services/playerPreferences";
import type { PlayerAdapterLaunchStatus } from "./services/playerAdapterSelection";
import type { SyncPlayService } from "./services/syncPlay";
import { discoverServers } from "./services/serverDiscovery";
import type { CompanionSettingsBridge } from "../shared/companionContracts";
import type { PlaybackCommandService } from "./services/playbackCommandService";
import { youtubeVideoId, type TrailerWindowController } from "./services/trailerWindow";
import type { SmartDownloadService } from "./services/smartDownloads";
import type { PlaybackMetadataService } from "./services/playbackMetadata";
import type { TrickplayService } from "./services/trickplay";
import type { YouTubeRoomService } from "./services/youtubeRooms";
import type { PlayerFeaturesService } from "./services/playerFeatures";
import { featureIpc, featureInputSchema } from "../shared/playerFeatures";
import { IPTV_IPC, iptvSetupSchema, iptvProviderInputSchema, iptvCatalogueSchema, iptvGroupsSchema, iptvPlaybackSchema, iptvScheduleSchema, iptvPosterSchema, iptvFavouriteSchema, iptvSeriesSchema, iptvRecordingScheduleSchema, iptvRecordingScheduleIdSchema } from "../shared/iptv";
import type { IptvRecordingService } from "./services/iptvRecording";
import type { IptvRecordingScheduleService } from "./services/iptvRecordingSchedule";
import type { IptvService } from "./services/iptvService";
import type { RtxVideoService } from "./services/rtxVideo";

type Handler<T> = (input: unknown) => Promise<T> | T;

export interface DownloadLocationController {
  getSummary(): Promise<DownloadLocationSummary>;
  choose(): Promise<DownloadLocationSummary | null>;
  useDefault(): Promise<DownloadLocationSummary>;
  open(): Promise<{ opened: boolean }>;
}

export interface UpdateCheckerController {
  getState(): UpdateCheckStatus;
  check(): Promise<UpdateCheckStatus>;
  install(): Promise<UpdateCheckStatus>;
  defer(): UpdateCheckStatus;
}

export interface SoloSessionDiagnosticsProvider {
  getSnapshot(): Promise<SoloSessionDiagnostics>;
}

export interface OpenSourceLicensesProvider {
  list(): OpenSourceLicenseInventory;
}

export interface CleanMachineDiagnosticsProvider {
  getSnapshot(): Promise<CleanMachineDiagnostics>;
  copyReport(): Promise<CleanMachineDiagnosticActionResult>;
  saveReport(): Promise<CleanMachineDiagnosticActionResult>;
}

export interface PlaybackViewportSink {
  updateViewport(viewport: VideoViewport & { deviceScaleFactor?: number }): void;
}

export interface CompanionController extends CompanionSettingsBridge {
  activateAfterLogin?(): Promise<void>;
  stopForSessionChange?(): Promise<void>;
}

function safeResult<T>(handler: Handler<T>): Handler<RpcResult<T>> {
  return async (input) => {
    try {
      return { ok: true, data: await handler(input) };
    } catch (error) {
      const safe = toPublicError(error);
      return {
        ok: false,
        error: {
          code: safe.code,
          message: safe.message,
          retryable: safe.status === undefined || safe.status >= 500,
        },
      };
    }
  };
}

function assertAuthorizedSender(event: IpcMainInvokeEvent, window: BrowserWindow): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()
    || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new AppError("UNAUTHORIZED_IPC", "This request is not authorized.");
  }
  let url: URL;
  try { url = new URL(event.senderFrame.url); } catch { throw new AppError("UNAUTHORIZED_IPC", "This request is not authorized."); }
  if (url.protocol !== "app:" || url.hostname !== "bundle") throw new AppError("UNAUTHORIZED_IPC", "This request is not authorized.");
}

export function registerIpcHandlers(
  ipcMain: IpcMain,
  window: BrowserWindow,
  api: JellyfinApi,
  artwork: ArtworkService,
  playback: PlayerController,
  downloads: DownloadManager,
  synchronization: Pick<OfflineSynchronizationService, "activate" | "deactivate" | "setWatched"> & Partial<Pick<OfflineSynchronizationService, "cacheEpisodes">>,
  syncPlay?: SyncPlayService,
  downloadLocation?: DownloadLocationController,
  videoHost?: PlaybackViewportSink,
  playerPreferences?: PlayerPreferencesService,
  playerAdapterStatus?: PlayerAdapterLaunchStatus,
  soloSessionDiagnostics?: SoloSessionDiagnosticsProvider,
  openSourceLicenses?: OpenSourceLicensesProvider,
  cleanMachineDiagnostics?: CleanMachineDiagnosticsProvider,
  companion?: CompanionController,
  playbackCommands?: PlaybackCommandService,
  trailerWindow?: TrailerWindowController,
  smartDownloads?: SmartDownloadService,
  playbackMetadata?: PlaybackMetadataService,
  trickplay?: TrickplayService,
  adapterSelectionAvailable = true,
  updates?: UpdateCheckerController,
  youtubeRooms?: YouTubeRoomService,
  playerFeatures?: PlayerFeaturesService,
  iptv?: IptvService,
  isShuttingDown: () => boolean = () => false,
  rtxVideo?: RtxVideoService,
  sportsSchedule?: SportsScheduleService,
  iptvRecording?: IptvRecordingService,
  iptvRecordingSchedule?: IptvRecordingScheduleService,
): void {
  const register = <T>(channel: string, handler: Handler<T>): void => {
    ipcMain.handle(channel, async (event, input) => {
      try {
        assertAuthorizedSender(event, window);
        if (isShuttingDown() && channel !== IPC.updatesGetState && channel !== IPC.updatesDefer) throw new AppError("APPLICATION_CLOSING", "Seeing Stone is closing. Reopen the app if the update could not start.");
      } catch (error) {
        const safe = toPublicError(error);
        return { ok: false, error: { code: safe.code, message: safe.message, retryable: false } } satisfies RpcResult<never>;
      }
      return safeResult(handler)(input);
    });
  };

  const requireIptv = (): IptvService => {
    if (!iptv) throw new AppError("IPTV_UNAVAILABLE", "IPTV is unavailable.", 503);
    return iptv;
  };
  register(IPTV_IPC.setup, (input) => requireIptv().setup(iptvSetupSchema.parse(input)));
  register(IPTV_IPC.startRecording, (input) => {
    const { playbackId } = playbackIdSchema.strict().parse(input);
    const active = playback.getState();
    if (!iptvRecording || active.playbackId !== playbackId || active.iptvIdentity?.contentType !== "live") {
      throw new AppError("IPTV_RECORDING_UNAVAILABLE", "Open a Direct IPTV live channel to record it.", 422);
    }
    return iptvRecording.start(playbackId);
  });
  register(IPTV_IPC.stopRecording, (input) => {
    emptySchema.strict().parse(input ?? {});
    return iptvRecording?.stop();
  });
  const requireRecordingSchedule = (): IptvRecordingScheduleService => {
    if (!iptvRecordingSchedule) throw new AppError("IPTV_RECORDING_UNAVAILABLE", "Scheduled IPTV recordings are unavailable.", 503);
    return iptvRecordingSchedule;
  };
  register(IPTV_IPC.createRecordingSchedule, (input) => requireRecordingSchedule().create(iptvRecordingScheduleSchema.parse(input)));
  register(IPTV_IPC.listRecordingSchedules, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireRecordingSchedule().list();
  });
  register(IPTV_IPC.cancelRecordingSchedule, (input) => requireRecordingSchedule().cancel(iptvRecordingScheduleIdSchema.parse(input).id));
  register(IPTV_IPC.openRecordingFolder, (input) => requireRecordingSchedule().showFolder(iptvRecordingScheduleIdSchema.parse(input).id));
  register(IPTV_IPC.poster, (input) => requireIptv().poster(iptvPosterSchema.parse(input)));
  register(IPTV_IPC.series, (input) => requireIptv().series(iptvSeriesSchema.parse(input)));
  register(IPTV_IPC.favourite, (input) => requireIptv().favourite(iptvFavouriteSchema.parse(input)));
  register(IPTV_IPC.schedule, (input) => { const value = iptvScheduleSchema.parse(input); return requireIptv().schedule(value.providerId, value.channelId); });
  register(IPTV_IPC.play, (input) => {
    requireIptv();
    const value = iptvPlaybackSchema.parse(input);
    if (!playbackCommands) throw new AppError("IPTV_UNAVAILABLE", "IPTV playback is unavailable.", 503);
    return playbackCommands.startIptv(value.identity);
  });
  register(IPTV_IPC.list, (input) => { emptySchema.strict().parse(input ?? {}); return requireIptv().list(); });
  register(IPTV_IPC.remove, (input) => requireIptv().remove(iptvProviderInputSchema.parse(input).providerId));
  register(IPTV_IPC.refresh, (input) => requireIptv().refresh(iptvProviderInputSchema.parse(input).providerId));
  register(IPTV_IPC.catalogue, (input) => requireIptv().catalogue(iptvCatalogueSchema.parse(input)));
  register(IPTV_IPC.groups, (input) => { const value = iptvGroupsSchema.parse(input); return requireIptv().groups(value.providerId, value.contentType); });

  const sports = iptv && playbackCommands ? new SportsHubService(api, iptv, playbackCommands, iptvRecordingSchedule) : null;
  const requireSports = () => {
    if (!sports) throw new AppError("SPORTS_UNAVAILABLE", "Sports Hub is unavailable.", 503);
    return sports;
  };
  register(SPORTS_IPC.importSchedule, (input) => requireSports().importSchedule(sportsImportSchema.parse(input).text));
  const requireSportsSchedule = () => {
    if (!sportsSchedule) throw new AppError("SPORTS_FEED_UNAVAILABLE", "Automatic sports schedules are unavailable.", 503);
    return sportsSchedule;
  };
  register(SPORTS_IPC.schedule, async (input) => {
    const hub = requireSports();
    const result = await requireSportsSchedule().state(sportsScheduleRequestSchema.parse(input));
    hub.setAutomaticEvents(result.events);
    return result;
  });
  register(SPORTS_IPC.settings, async (input) => {
    const hub = requireSports();
    const value = sportsScheduleSettingsSchema.parse(input);
    await requireSportsSchedule().update(value);
    if (value.action !== "interval") hub.setAutomaticEvents([]);
  });
  register(SPORTS_IPC.openFeedWebsite, async (input) => {
    const { source } = sportsFeedWebsiteSchema.parse(input);
    await shell.openExternal(source === "guide" ? "https://epgtalk.com/" : "https://bigballsdata.com/pricing");
  });
  register(SPORTS_IPC.find, (input) => requireSports().find(sportsFindSchema.parse(input).eventId));
  register(SPORTS_IPC.verify, (input) => requireSports().verify(sportsCandidateSchema.parse(input)));
  register(SPORTS_IPC.tune, (input) => requireSports().tune(sportsCandidateSchema.parse(input)));
  register(SPORTS_IPC.planRecording, (input) => requireSports().planRecording(sportsCandidateSchema.parse(input)));
  register(SPORTS_IPC.scheduleRecording, (input) => requireSports().scheduleRecording(sportsRecordingSchema.parse(input)));

  register(featureIpc.command, (input) => {
    if (!playerFeatures) throw new AppError("FEATURES_UNAVAILABLE", "Player features are unavailable.", 503);
    return playerFeatures.command(featureInputSchema.parse(input));
  });
  const requireNoFeatureRoom = (): void => {
    if (playerFeatures?.isJoined()) throw new AppError("FEATURE_ROOM_CONFLICT", "Leave your Seeing Stone room first.", 409);
  };

  register(IPC.applicationClose, (input) => {
    emptySchema.strict().parse(input ?? {});
    window.close();
  });
  register(IPC.serverDiscover, () => discoverServers());
  register(IPC.serverConnect, async (input) => {
    await companion?.stopForSessionChange?.();
    return api.connect(serverUrlSchema.strict().parse(input).url);
  });
  register(IPC.sessionLogin, async (input) => {
    const value = loginSchema.strict().parse(input);
    await syncPlay?.deactivate();
    youtubeRooms?.deactivate();
    playerFeatures?.deactivate();
    artwork.clear();
    playbackMetadata?.clear();
    trickplay?.clear();
    await playback.clear();
    await smartDownloads?.deactivate();
    await downloads.deactivate();
    synchronization.deactivate();
    await companion?.stopForSessionChange?.();
    const session = await api.login(value.connectionId, value.username, value.password, value.remember);
    await downloads.activate();
    await smartDownloads?.activate();
    synchronization.activate();
    await syncPlay?.activate();
    await youtubeRooms?.activate();
    await playerFeatures?.activate();
    await companion?.activateAfterLogin?.();
    return session;
  });
  register(IPC.sessionRestore, async () => {
    await syncPlay?.deactivate();
    youtubeRooms?.deactivate();
    playerFeatures?.deactivate();
    await smartDownloads?.deactivate();
    await downloads.deactivate();
    synchronization.deactivate();
    await companion?.stopForSessionChange?.();
    artwork.clear();
    playbackMetadata?.clear();
    trickplay?.clear();
    await playback.clear();
    const session = await api.restore();
    if (session.authenticated) {
      await downloads.activate();
      await smartDownloads?.activate();
      synchronization.activate();
      await syncPlay?.activate();
      await youtubeRooms?.activate();
      await playerFeatures?.activate();
      await companion?.activateAfterLogin?.();
    }
    return session;
  });
  register(IPC.sessionGetState, () => api.getSafeSession());
  register(IPC.sessionLogout, async () => {
    await companion?.stopForSessionChange?.();
    await syncPlay?.deactivate();
    youtubeRooms?.deactivate();
    playerFeatures?.deactivate();
    artwork.clear();
    playbackMetadata?.clear();
    trickplay?.clear();
    await playback.clear();
    await smartDownloads?.deactivate();
    await downloads.deactivate();
    synchronization.deactivate();
    return api.logout();
  });
  register(IPC.homeGet, () => api.getHome());
  register(IPC.librariesList, () => api.getLibraries());
  register(IPC.librariesGetItems, (input) => {
    const value = libraryItemsSchema.strict().parse(input);
    return api.getLibraryItems(value.libraryId, value.type, value.limit);
  });
  register(IPC.browseGet, (input) => api.browse(browseSchema.parse(input)));
  register(IPC.librariesGetFilterOptions, (input) => api.getLibraryFilterOptions(libraryFilterOptionsSchema.parse(input)));
  register(IPC.peopleGetResults, (input) => api.getPersonMediaResults(itemIdSchema.strict().parse(input).itemId));
  register(IPC.searchQuery, (input) => api.search(searchSchema.strict().parse(input).query));
  register(IPC.itemsGetDetails, (input) => api.getDetails(itemIdSchema.strict().parse(input).itemId));
  register(IPC.itemsOpenTrailer, async (input) => {
    const value = trailerOpenSchema.strict().parse(input);
    if (!trailerWindow) {
      return { opened: await api.openTrailer(value.itemId), mode: "external" as const, embedUrl: null };
    }
    const url = await api.getTrailerUrl(value.itemId);
    if (!url) return { opened: false, mode: null, embedUrl: null };
    const result = await trailerWindow.open(url, value.openExternally);
    return { opened: true, ...result };
  });
  register(IPC.itemsSetWatched, async (input) => {
    const value = watchedStateSchema.strict().parse(input);
    const result = await synchronization.setWatched(value.itemId, value.watched);
    if (value.watched) void smartDownloads?.notifyWatchedItem(value.itemId);
    return result;
  });
  register(IPC.showsGetSeasons, (input) => api.getSeasons(itemIdSchema.strict().parse(input).itemId));
  register(IPC.showsGetEpisodes, async (input) => {
    const value = episodesSchema.strict().parse(input);
    const episodes = await api.getEpisodes(value.seriesId, value.seasonId);
    return synchronization.cacheEpisodes
      ? synchronization.cacheEpisodes(value.seriesId, value.seasonId, episodes)
      : episodes;
  });
  register(IPC.artworkGetUrl, (input) => artwork.getUrl(artworkSchema.strict().parse(input)));
  register(IPC.playbackFeaturesGetMediaSegments, (input) => {
    if (!playbackMetadata) throw new AppError("PLAYBACK_FEATURES_UNAVAILABLE", "Playback features are unavailable.", 503);
    return playbackMetadata.getMediaSegments(playbackIdSchema.strict().parse(input).playbackId);
  });
  register(IPC.playbackFeaturesGetTrickplayManifest, (input) => {
    if (!trickplay) throw new AppError("PLAYBACK_FEATURES_UNAVAILABLE", "Playback features are unavailable.", 503);
    return trickplay.getManifest(playbackIdSchema.strict().parse(input).playbackId);
  });
  register(IPC.playbackFeaturesGetTrickplaySpriteUrl, (input) => {
    if (!trickplay) throw new AppError("PLAYBACK_FEATURES_UNAVAILABLE", "Playback features are unavailable.", 503);
    const value = trickplaySpriteSchema.strict().parse(input);
    return trickplay.getSpriteUrl(value.playbackId, value.manifestId, value.spriteIndex);
  });
  register(IPC.mediaSourcesGetCapabilities, (input) => api.getMediaSourceCapabilities(itemIdSchema.strict().parse(input).itemId));
  register(IPC.mediaSourcesGetVersions, (input) => api.getMovieVersions(movieVersionsSchema.parse(input).itemIds));
  register(IPC.liveTvGetStatus, (input) => {
    emptySchema.strict().parse(input ?? {});
    return api.getLiveTvStatus();
  });
  register(IPC.liveTvGetGuide, (input) => {
    const value = liveTvGuideSchema.parse(input);
    return api.getLiveTvGuide(value.startUtc, value.endUtc);
  });
  register(IPC.liveTvSearchPrograms, (input) => api.getLiveTvProgramSearch(liveTvProgramSearchSchema.parse(input).query));
  register(IPC.liveTvGetRecordings, (input) => {
    const value = liveTvPageSchema.parse(input ?? {});
    return api.getLiveTvRecordings(value.startIndex, value.limit);
  });
  register(IPC.liveTvGetTimers, (input) => {
    emptySchema.strict().parse(input ?? {});
    return api.getLiveTvTimers();
  });
  register(IPC.liveTvGetSeriesTimers, (input) => {
    emptySchema.strict().parse(input ?? {});
    return api.getLiveTvSeriesTimers();
  });
  register(IPC.liveTvCreateRecording, async (input) => {
    const value = liveTvCreateRecordingSchema.parse(input);
    await api.createLiveTvRecording(value.programId, value.series, value.options);
  });
  register(IPC.liveTvRecordCurrent, (input) => {
    const { playbackId } = playbackIdSchema.strict().parse(input);
    const active = playback.getState();
    if (active.playbackId !== playbackId || active.contentKind !== "live-tv" || active.iptvIdentity || !active.itemId) {
      throw new AppError("LIVE_TV_RECORDING_UNAVAILABLE", "Open a Jellyfin live channel to record its current program.", 422);
    }
    return api.recordCurrentLiveTvProgram(active.itemId);
  });
  register(IPC.liveTvUpdateSchedule, async (input) => {
    const value = liveTvUpdateScheduleSchema.parse(input);
    await api.updateLiveTvSchedule(value.id, value.series, value.options);
  });
  register(IPC.liveTvCancelSchedule, async (input) => {
    const value = liveTvCancelScheduleSchema.parse(input);
    await api.cancelLiveTvSchedule(value.id, value.series);
  });
  register(IPC.liveTvDeleteRecording, async (input) => {
    await api.deleteLiveTvRecording(liveTvDeleteRecordingSchema.parse(input).recordingId);
  });
  register(IPC.downloadsList, (input) => {
    emptySchema.strict().parse(input ?? {});
    return downloads.list();
  });
  register(IPC.downloadsListOfflinePlayable, (input) => {
    emptySchema.strict().parse(input ?? {});
    return downloads.listOfflinePlayable();
  });
  register(IPC.downloadsGetLocation, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!downloadLocation) throw new AppError("DOWNLOAD_LOCATION_UNAVAILABLE", "Download location settings are unavailable.", 503);
    return downloadLocation.getSummary();
  });
  register(IPC.downloadsGetStorage, (input) => {
    emptySchema.strict().parse(input ?? {});
    return downloads.getStorageSummary();
  });
  register(IPC.downloadsChooseLocation, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!downloadLocation) throw new AppError("DOWNLOAD_LOCATION_UNAVAILABLE", "Download location settings are unavailable.", 503);
    return downloadLocation.choose();
  });
  register(IPC.downloadsUseDefaultLocation, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!downloadLocation) throw new AppError("DOWNLOAD_LOCATION_UNAVAILABLE", "Download location settings are unavailable.", 503);
    return downloadLocation.useDefault();
  });
  register(IPC.downloadsOpenLocation, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!downloadLocation) throw new AppError("DOWNLOAD_LOCATION_UNAVAILABLE", "Download location settings are unavailable.", 503);
    return downloadLocation.open();
  });
  register(IPC.downloadsStart, (input) => {
    const value = downloadStartSchema.strict().parse(input);
    return downloads.start(value.itemId, value.preferredMediaSourceId);
  });
  register(IPC.downloadsPause, (input) => downloads.pause(downloadIdSchema.strict().parse(input).downloadId));
  register(IPC.downloadsResume, (input) => downloads.resume(downloadIdSchema.strict().parse(input).downloadId));
  register(IPC.downloadsRetry, (input) => downloads.retry(downloadIdSchema.strict().parse(input).downloadId));
  register(IPC.downloadsCancel, (input) => downloads.cancel(downloadIdSchema.strict().parse(input).downloadId));
  register(IPC.downloadsDelete, (input) => downloads.delete(downloadIdSchema.strict().parse(input).downloadId));
  register(IPC.downloadsSetKeep, (input) => {
    const value = downloadKeepSchema.strict().parse(input);
    return downloads.setKeep(value.downloadId, value.keepDownloaded);
  });
  register(IPC.downloadsPauseAll, (input) => { emptySchema.strict().parse(input ?? {}); return downloads.pauseAll(); });
  register(IPC.downloadsResumePaused, (input) => { emptySchema.strict().parse(input ?? {}); return downloads.resumePaused(); });
  register(IPC.downloadsWatchedPreview, (input) => { emptySchema.strict().parse(input ?? {}); return downloads.getWatchedCleanupPreview(); });
  register(IPC.downloadsDeleteWatched, (input) => { emptySchema.strict().parse(input ?? {}); return downloads.deleteWatched(); });
  register(IPC.updatesCheck, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!updates) throw new AppError("UPDATE_CHECK_UNAVAILABLE", "Update checking is unavailable.", 503);
    return updates.check();
  });
  register(IPC.updatesGetState, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!updates) throw new AppError("UPDATE_CHECK_UNAVAILABLE", "Update checking is unavailable.", 503);
    return updates.getState();
  });
  register(IPC.updatesInstall, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!updates) throw new AppError("UPDATE_CHECK_UNAVAILABLE", "Updates are unavailable.", 503);
    return updates.install();
  });
  register(IPC.updatesDefer, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!updates) throw new AppError("UPDATE_CHECK_UNAVAILABLE", "Updates are unavailable.", 503);
    return updates.defer();
  });
  register(IPC.smartDownloadsGetState, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    return smartDownloads.getState();
  });
  register(IPC.smartDownloadsFollow, (input) => {
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    const value = smartDownloadFollowSchema.strict().parse(input);
    return smartDownloads.follow(value.seriesId, value.episodeLimit);
  });
  register(IPC.smartDownloadsSetLimit, (input) => {
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    const value = smartDownloadFollowSchema.strict().parse(input);
    return smartDownloads.setLimit(value.seriesId, value.episodeLimit);
  });
  register(IPC.smartDownloadsCheckNow, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    return smartDownloads.checkNow();
  });
  register(IPC.smartDownloadsUnfollow, (input) => {
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    const value = smartDownloadUnfollowSchema.strict().parse(input);
    return smartDownloads.unfollow(value.seriesId, value.disposition);
  });
  register(IPC.smartDownloadsSkip, (input) => {
    if (!smartDownloads) throw new AppError("SMART_DOWNLOADS_UNAVAILABLE", "Smart Downloads are unavailable.", 503);
    return smartDownloads.skip(downloadIdSchema.strict().parse(input).downloadId);
  });
  register(IPC.playbackStart, (input) => {
    const value = playbackStartSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.start(value.itemId, value.resumeMode, false, "local-user", value.progressiveOnly === true, value.preferredMediaSourceId);
    if (value.progressiveOnly && syncPlay?.isJoined()) {
      throw new AppError("PROGRESSIVE_SYNCPLAY_UNAVAILABLE", "Watch while downloading is unavailable in a watch party.", 409);
    }
    if (syncPlay?.isJoined()) {
      if (value.preferredMediaSourceId) throw new AppError("MOVIE_VERSION_WATCH_PARTY_UNAVAILABLE", "Specific movie versions are unavailable in a watch party. Choose Auto / Best Available.", 409);
      return syncPlay.selectItem(value.itemId, value.resumeMode);
    }
    return playback.loadItem(value.itemId, value.resumeMode, value.progressiveOnly
      ? { origin: "local-user", requireProgressive: true }
      : { origin: "local-user", preferredMediaSourceId: value.preferredMediaSourceId });
  });
  register(IPC.playbackStartLive, (input) => {
    const value = liveTvPlaybackSchema.parse(input);
    if (playbackCommands) return playbackCommands.startLive(value.channelId, "local-user");
    if (syncPlay?.isJoined()) throw new AppError("LIVE_TV_WATCH_PARTY_UNAVAILABLE", "Live TV cannot be started in a watch party.", 409);
    return playback.loadItem(value.channelId, "start-over", { origin: "local-user" });
  });
  register(IPC.playbackSetPaused, (input) => {
    const value = playbackPauseSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.setPaused(value.playbackId, value.paused, "local-user");
    if (syncPlay?.isJoined()) return syncPlay.requestPaused(value.paused);
    return playback.setPaused(value.playbackId, value.paused, { origin: "local-user" });
  });
  register(IPC.playbackSeek, (input) => {
    const value = playbackSeekSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.seek(value.playbackId, value.positionTicks, "local-user");
    if (syncPlay?.isJoined()) return syncPlay.requestSeek(value.positionTicks);
    return playback.seek(value.playbackId, value.positionTicks, { origin: "local-user" });
  });
  register(IPC.playbackSetRate, (input) => {
    const value = playbackRateSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.setRate(value.playbackId, value.rate, "local-user");
    return playback.setRate(value.playbackId, value.rate, { origin: "local-user" });
  });
  register(IPC.playbackSetVolume, (input) => {
    const value = playbackVolumeSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.setVolume(value.playbackId, value.volume, "local-user");
    return playback.setVolume(value.playbackId, value.volume, { origin: "local-user" });
  });
  register(IPC.playbackSelectAudio, (input) => {
    const value = playbackTrackSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.selectAudio(value.playbackId, value.trackId);
    return playback.selectAudio(value.playbackId, value.trackId);
  });
  register(IPC.playbackSelectSubtitle, (input) => {
    const value = playbackTrackSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.selectSubtitle(value.playbackId, value.trackId);
    return playback.selectSubtitle(value.playbackId, value.trackId);
  });
  register(IPC.playbackSetFullscreen, (input) => {
    const value = playbackFullscreenSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.setFullscreen(value.playbackId, value.fullscreen, "local-user");
    return playback.setFullscreen(value.playbackId, value.fullscreen, { origin: "local-user" });
  });
  register(IPC.playbackContinueNextEpisode, (input) => {
    const value = playbackIdSchema.strict().parse(input);
    return playback.continueNextEpisode(value.playbackId, { origin: "local-user" });
  });
  register(IPC.playbackCancelNextEpisode, (input) => {
    const value = playbackIdSchema.strict().parse(input);
    return playback.cancelNextEpisode(value.playbackId, { origin: "local-user" });
  });
  register(IPC.playbackStop, (input) => {
    const value = playbackIdSchema.strict().parse(input);
    if (playbackCommands) return playbackCommands.stop(value.playbackId, "local-user");
    if (syncPlay?.isJoined()) return syncPlay.requestStop();
    return playback.stop(value.playbackId, "stopped", { origin: "local-user" });
  });
  register(IPC.playbackGetState, () => playback.getState());
  register(IPC.playbackSetViewport, (input) => {
    const viewport = playbackViewportSchema.strict().parse(input);
    videoHost?.updateViewport(viewport);
    return { embedded: Boolean(videoHost) };
  });
  const adapterPreference = async () => {
    if (!playerPreferences) throw new AppError("PLAYER_PREFERENCES_UNAVAILABLE", "Player preferences are unavailable.", 503);
    const selected = (await playerPreferences.get()).adapterMode ?? "legacy";
    const active = playerAdapterStatus?.active ?? (videoHost ? "embedded" : "legacy");
    const launchSelection = playerAdapterStatus?.launchSelection ?? active;
    return {
      active,
      selected,
      launchSelection,
      adapterSelectionAvailable,
      embeddedAvailable: playerAdapterStatus?.embeddedAvailable ?? true,
      libmpvAvailable: playerAdapterStatus?.libmpvAvailable ?? false,
      fallbackActive: playerAdapterStatus?.fallbackActive ?? false,
      fallbackFrom: playerAdapterStatus?.fallbackFrom ?? null,
      fallbackReason: playerAdapterStatus?.fallbackReason ?? null,
      restartRequired: selected !== launchSelection,
    } as const;
  };
  register(IPC.playbackGetAdapterPreference, adapterPreference);
  register(IPC.playbackGetRtxVideoPreference, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!rtxVideo) throw new AppError("PLAYER_PREFERENCES_UNAVAILABLE", "Video upscaling settings are unavailable.", 503);
    return rtxVideo.get();
  });
  register(IPC.playbackSetRtxVideoPreference, (input) => {
    const { mode } = z.object({ mode: z.enum(["auto", "off"]) }).strict().parse(input);
    if (!rtxVideo) throw new AppError("PLAYER_PREFERENCES_UNAVAILABLE", "Video upscaling settings are unavailable.", 503);
    return rtxVideo.setMode(mode);
  });
  register(IPC.playbackSetAdapterPreference, async (input) => {
    if (!playerPreferences) throw new AppError("PLAYER_PREFERENCES_UNAVAILABLE", "Player preferences are unavailable.", 503);
    const { mode } = playbackAdapterPreferenceSchema.strict().parse(input);
    if (!adapterSelectionAvailable) return adapterPreference();
    await playerPreferences.setAdapterMode(mode);
    return adapterPreference();
  });
  register(IPC.sessionPanelGetSolo, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!soloSessionDiagnostics) throw new AppError("SESSION_DIAGNOSTICS_UNAVAILABLE", "Session diagnostics are unavailable.", 503);
    return soloSessionDiagnostics.getSnapshot();
  });
  register(IPC.licensesList, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!openSourceLicenses) throw new AppError("LICENSES_UNAVAILABLE", "Open source license information is unavailable.", 503);
    return openSourceLicenses.list();
  });
  register(IPC.diagnosticsGetCleanMachine, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!cleanMachineDiagnostics) throw new AppError("DIAGNOSTICS_UNAVAILABLE", "Clean-machine diagnostics are unavailable.", 503);
    return cleanMachineDiagnostics.getSnapshot();
  });
  register(IPC.diagnosticsCopyCleanMachine, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!cleanMachineDiagnostics) throw new AppError("DIAGNOSTICS_UNAVAILABLE", "Clean-machine diagnostics are unavailable.", 503);
    return cleanMachineDiagnostics.copyReport();
  });
  register(IPC.diagnosticsSaveCleanMachine, (input) => {
    emptySchema.strict().parse(input ?? {});
    if (!cleanMachineDiagnostics) throw new AppError("DIAGNOSTICS_UNAVAILABLE", "Clean-machine diagnostics are unavailable.", 503);
    return cleanMachineDiagnostics.saveReport();
  });
  const requireCompanion = (): CompanionController => {
    if (!companion) throw new AppError("COMPANION_UNAVAILABLE", "Companion Remote is unavailable in this build.", 503);
    return companion;
  };
  register(IPC.companionGetStatus, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireCompanion().getStatus();
  });
  register(IPC.companionSetEnabled, (input) => requireCompanion().setEnabled(
    z.object({ enabled: z.boolean() }).strict().parse(input),
  ));
  register(IPC.companionYouTubeSettings, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireCompanion().getYouTubeSearchSettings();
  });
  register(IPC.companionYouTubeSetKey, (input) => requireCompanion().setYouTubeApiKey(
    z.object({ apiKey: z.string().trim().max(256).refine(value => value === "" || /^[A-Za-z0-9_-]{20,256}$/.test(value)) }).strict().parse(input),
  ));
  register(IPC.companionSelectNetwork, (input) => requireCompanion().selectNetwork(
    z.object({ networkId: z.string().min(1).max(128) }).strict().parse(input),
  ));
  register(IPC.companionBeginPairing, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireCompanion().beginPairing();
  });
  register(IPC.companionCancelPairing, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireCompanion().cancelPairing();
  });
  register(IPC.companionRenameDevice, (input) => requireCompanion().renameDevice(
    z.object({ deviceId: z.string().uuid(), name: z.string().min(1).max(40) }).strict().parse(input),
  ));
  register(IPC.companionRevokeDevice, (input) => requireCompanion().revokeDevice(
    z.object({ deviceId: z.string().uuid() }).strict().parse(input),
  ));
  register(IPC.companionRegeneratePort, (input) => requireCompanion().regeneratePort(
    z.object({ confirmed: z.literal(true) }).strict().parse(input),
  ));
  const requireSyncPlay = (): SyncPlayService => {
    if (!syncPlay) throw new AppError("SYNCPLAY_UNAVAILABLE", "Watch parties are unavailable in this build.", 503);
    return syncPlay;
  };
  register(IPC.watchPartiesGetState, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().getState();
  });
  register(IPC.watchPartiesList, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().list();
  });
  register(IPC.watchPartiesCreate, (input) => { requireNoFeatureRoom(); return requireSyncPlay().create(watchPartyCreateSchema.strict().parse(input).name); });
  register(IPC.watchPartiesJoin, (input) => { requireNoFeatureRoom(); return requireSyncPlay().join(watchPartyGroupSchema.strict().parse(input).groupId); });
  register(IPC.watchPartiesLeave, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().leave();
  });
  register(IPC.watchPartiesWait, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().waitForAll();
  });
  register(IPC.watchPartiesContinue, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().continueAfterBuffering();
  });
  register(IPC.watchPartiesResync, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().resyncGroup();
  });
  register(IPC.watchPartiesRetryPreparation, (input) => {
    emptySchema.strict().parse(input ?? {});
    return requireSyncPlay().retryPreparation();
  });
  register(IPC.watchPartiesSetLocalSyncOffset, (input) => requireSyncPlay().setLocalSyncOffset(
    watchPartySyncOffsetSchema.strict().parse(input).offsetMilliseconds,
  ));
  register(IPC.watchPartiesSetBufferingPolicy, (input) => requireSyncPlay().setBufferingPolicy(
    bufferingPolicyPreferenceSchema.strict().parse(input).mode,
  ));
  register(IPC.watchPartiesSetVisible, (input) => requireSyncPlay().setViewVisible(watchPartyVisibilitySchema.strict().parse(input).visible));

  const requireYouTubeRooms = (): YouTubeRoomService => {
    if (!youtubeRooms) throw new AppError("YOUTUBE_ROOMS_UNAVAILABLE", "YouTube Rooms are unavailable in this build.", 503);
    return youtubeRooms;
  };
  register(IPC.youtubeRoomsGetState, () => requireYouTubeRooms().refresh());
  register(IPC.youtubeRoomsTestAlone, async (input) => {
    const youtubeUrl = youtubeRoomVideoSchema.strict().parse(input).youtubeUrl;
    const videoId = youtubeVideoId(youtubeUrl);
    if (!videoId) throw new AppError("INVALID_YOUTUBE_URL", "Paste a supported YouTube video URL.", 400);
    if (!trailerWindow) throw new AppError("YOUTUBE_TEST_UNAVAILABLE", "The solo YouTube player is unavailable in this build.", 503);
    const result = await trailerWindow.open(`https://www.youtube.com/watch?v=${videoId}`);
    return { opened: true, ...result };
  });
  register(IPC.youtubeRoomsCreate, (input) => {
    requireNoFeatureRoom();
    const value = youtubeRoomCreateSchema.strict().parse(input);
    return requireYouTubeRooms().create(value.name, value.youtubeUrl);
  });
  register(IPC.youtubeRoomsJoin, (input) => { requireNoFeatureRoom(); return requireYouTubeRooms().join(youtubeRoomJoinSchema.strict().parse(input).roomId); });
  register(IPC.youtubeRoomsLeave, () => requireYouTubeRooms().leave());
  register(IPC.youtubeRoomsSetVideo, (input) => requireYouTubeRooms().setVideo(youtubeRoomVideoSchema.strict().parse(input).youtubeUrl));
  register(IPC.youtubeRoomsAddToQueue, (input) => requireYouTubeRooms().addToQueue(youtubeRoomQueueAddSchema.strict().parse(input)));
  register(IPC.youtubeRoomsQueueAction, (input) => requireYouTubeRooms().queueAction(youtubeRoomQueueActionSchema.strict().parse(input)));
  register(IPC.youtubeRoomsAdvance, (input) => requireYouTubeRooms().advance(youtubeRoomAdvanceSchema.strict().parse(input).expectedVideoId));
  register(IPC.youtubeRoomsHandoff, (input) => requireYouTubeRooms().handoff(youtubeRoomHandoffSchema.strict().parse(input)));
  register(IPC.youtubeRoomsAction, (input) => requireYouTubeRooms().action(youtubeRoomActionSchema.strict().parse(input)));
  register(IPC.youtubeRoomsPresence, (input) => requireYouTubeRooms().setPresence(youtubeRoomPresenceSchema.strict().parse(input).status));
  register(IPC.youtubeRoomsSetVisible, (input) => requireYouTubeRooms().setVisible(watchPartyVisibilitySchema.strict().parse(input).visible));
}
