import { parentPort, threadId, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import {
  DATABASE_SCHEMA_VERSION,
  type ApplicationPreferenceRecord,
  type DownloadBundleRecord,
  type DownloadJobRecord,
  type DownloadJobState,
  type LocalVersionRecord,
  type MediaItemRecord,
  type MediaSourceRecord,
  type OfflinePlayableRecord,
  type PersistenceHealth,
  type PersistenceOperation,
  type PersistenceRequest,
  type PersistenceResponse,
  type PlaybackHeadRecord,
  type PlaybackRevisionRecord,
  type SmartSeriesRecord,
  type IptvProviderRecord,
  type IptvCatalogueOperation,
  type IptvCatalogueRecord,
} from "./persistenceTypes";

const port = parentPort;
if (!port) throw new Error("Persistence worker requires a parent port.");

class PersistenceWorkerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const databasePath = String((workerData as { databasePath?: unknown }).databasePath ?? "");
let database: DatabaseSync | null = null;
let health: PersistenceHealth | null = null;

const MIGRATION_1 = `
CREATE TABLE servers (
  server_id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE profiles (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id),
  FOREIGN KEY (server_id) REFERENCES servers(server_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE media_items (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('Movie', 'Episode', 'Video')),
  name TEXT NOT NULL,
  series_id TEXT,
  season_id TEXT,
  runtime_ticks INTEGER NOT NULL CHECK (runtime_ticks >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id, item_id),
  FOREIGN KEY (server_id, user_id) REFERENCES profiles(server_id, user_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE media_sources (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  media_source_id TEXT NOT NULL,
  container TEXT,
  expected_size INTEGER CHECK (expected_size IS NULL OR expected_size >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id, item_id, media_source_id),
  FOREIGN KEY (server_id, user_id, item_id) REFERENCES media_items(server_id, user_id, item_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE download_jobs (
  download_id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  media_source_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'smart')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'downloading', 'paused', 'completed', 'failed', 'cancelled')),
  smart_managed INTEGER NOT NULL CHECK (smart_managed IN (0, 1)),
  keep_downloaded INTEGER NOT NULL CHECK (keep_downloaded IN (0, 1)),
  quality_profile TEXT,
  bytes_downloaded INTEGER NOT NULL CHECK (bytes_downloaded >= 0),
  expected_size INTEGER CHECK (expected_size IS NULL OR expected_size >= 0),
  retry_count INTEGER NOT NULL CHECK (retry_count >= 0),
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  FOREIGN KEY (server_id, user_id, item_id) REFERENCES media_items(server_id, user_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (server_id, user_id, item_id, media_source_id)
    REFERENCES media_sources(server_id, user_id, item_id, media_source_id)
) STRICT;

CREATE INDEX download_jobs_item_idx ON download_jobs(server_id, user_id, item_id, updated_at DESC);
CREATE INDEX download_jobs_queue_idx ON download_jobs(state, updated_at) WHERE state IN ('queued', 'downloading', 'paused', 'failed');
CREATE UNIQUE INDEX download_jobs_active_identity_idx ON download_jobs(
  server_id, user_id, item_id, COALESCE(media_source_id, ''), COALESCE(quality_profile, '')
) WHERE state IN ('queued', 'downloading', 'paused', 'failed');

CREATE TABLE local_versions (
  local_version_id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  media_source_id TEXT,
  download_id TEXT,
  storage_root TEXT NOT NULL,
  local_path TEXT NOT NULL,
  path_key TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'smart', 'imported')),
  smart_managed INTEGER NOT NULL CHECK (smart_managed IN (0, 1)),
  keep_downloaded INTEGER NOT NULL CHECK (keep_downloaded IN (0, 1)),
  file_state TEXT NOT NULL CHECK (file_state IN ('staging', 'finalized', 'missing', 'invalid')),
  probe_state TEXT NOT NULL CHECK (probe_state IN ('pending', 'valid', 'invalid')),
  expected_size INTEGER CHECK (expected_size IS NULL OR expected_size >= 0),
  actual_size INTEGER CHECK (actual_size IS NULL OR actual_size >= 0),
  container TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (server_id, user_id, item_id) REFERENCES media_items(server_id, user_id, item_id) ON DELETE CASCADE,
  FOREIGN KEY (server_id, user_id, item_id, media_source_id)
    REFERENCES media_sources(server_id, user_id, item_id, media_source_id),
  FOREIGN KEY (download_id) REFERENCES download_jobs(download_id),
  CHECK (file_state <> 'finalized' OR (probe_state = 'valid' AND actual_size IS NOT NULL)),
  CHECK (file_state <> 'finalized' OR expected_size IS NULL OR expected_size = actual_size)
) STRICT;

CREATE INDEX local_versions_item_idx ON local_versions(server_id, user_id, item_id, file_state, probe_state);

CREATE TABLE playback_heads (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  latest_revision INTEGER NOT NULL CHECK (latest_revision >= 1),
  action_kind TEXT NOT NULL CHECK (action_kind IN ('progress', 'completed', 'start_over', 'replay', 'mark_watched', 'mark_unwatched')),
  position_ticks INTEGER NOT NULL CHECK (position_ticks >= 0),
  watched INTEGER NOT NULL CHECK (watched IN (0, 1)),
  occurred_at INTEGER NOT NULL,
  last_succeeded_revision INTEGER NOT NULL CHECK (last_succeeded_revision >= 0),
  last_succeeded_position_ticks INTEGER NOT NULL CHECK (last_succeeded_position_ticks >= 0),
  last_succeeded_watched INTEGER NOT NULL CHECK (last_succeeded_watched IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, user_id, item_id),
  FOREIGN KEY (server_id, user_id, item_id) REFERENCES media_items(server_id, user_id, item_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE playback_revisions (
  revision_id INTEGER PRIMARY KEY,
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  local_revision INTEGER NOT NULL CHECK (local_revision >= 1),
  action_kind TEXT NOT NULL CHECK (action_kind IN ('progress', 'completed', 'start_over', 'replay', 'mark_watched', 'mark_unwatched')),
  position_ticks INTEGER NOT NULL CHECK (position_ticks >= 0),
  watched INTEGER NOT NULL CHECK (watched IN (0, 1)),
  completion_event INTEGER NOT NULL CHECK (completion_event IN (0, 1)),
  occurred_at INTEGER NOT NULL,
  sync_state TEXT NOT NULL CHECK (sync_state IN ('pending', 'succeeded', 'failed', 'superseded')),
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  last_error TEXT,
  synced_at INTEGER,
  UNIQUE (server_id, user_id, item_id, local_revision),
  FOREIGN KEY (server_id, user_id, item_id) REFERENCES media_items(server_id, user_id, item_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX playback_revisions_pending_idx
  ON playback_revisions(sync_state, server_id, user_id, item_id, local_revision)
  WHERE sync_state IN ('pending', 'failed');
`;

const MIGRATION_2 = `
ALTER TABLE playback_revisions ADD COLUMN report_kind TEXT
  CHECK (report_kind IS NULL OR report_kind IN ('start', 'progress', 'stop'));
ALTER TABLE playback_revisions ADD COLUMN report_media_source_id TEXT;
ALTER TABLE playback_revisions ADD COLUMN report_play_method TEXT
  CHECK (report_play_method IS NULL OR report_play_method IN ('DirectPlay', 'DirectStream', 'Transcode'));
ALTER TABLE playback_revisions ADD COLUMN report_play_session_id TEXT;
ALTER TABLE playback_revisions ADD COLUMN report_paused INTEGER
  CHECK (report_paused IS NULL OR report_paused IN (0, 1));
ALTER TABLE playback_revisions ADD COLUMN report_can_seek INTEGER
  CHECK (report_can_seek IS NULL OR report_can_seek IN (0, 1));
ALTER TABLE playback_revisions ADD COLUMN report_audio_stream_index INTEGER
  CHECK (report_audio_stream_index IS NULL OR report_audio_stream_index >= 0);
ALTER TABLE playback_revisions ADD COLUMN report_subtitle_stream_index INTEGER
  CHECK (report_subtitle_stream_index IS NULL OR report_subtitle_stream_index >= 0);
`;

const MIGRATION_3 = `
ALTER TABLE playback_revisions ADD COLUMN report_conflict_policy TEXT
  CHECK (report_conflict_policy IS NULL OR report_conflict_policy IN ('automatic', 'explicit'));
`;

const MIGRATION_4 = `
CREATE TABLE application_preferences (
  preference_key TEXT PRIMARY KEY
    CHECK (preference_key IN ('player.adapter-mode', 'watchparty.buffering-policy', 'player.cached-diagnostics')),
  value_json TEXT NOT NULL CHECK (length(value_json) BETWEEN 1 AND 16384),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT, WITHOUT ROWID;
`;

const MIGRATION_5 = `
ALTER TABLE media_items ADD COLUMN metadata_json TEXT
  CHECK (metadata_json IS NULL OR length(metadata_json) BETWEEN 2 AND 65536);
ALTER TABLE media_items ADD COLUMN next_up_json TEXT
  CHECK (next_up_json IS NULL OR length(next_up_json) BETWEEN 2 AND 65536);
ALTER TABLE media_sources ADD COLUMN diagnostics_json TEXT
  CHECK (diagnostics_json IS NULL OR length(diagnostics_json) BETWEEN 2 AND 16384);
CREATE INDEX local_versions_offline_idx
  ON local_versions(server_id, user_id, updated_at DESC, item_id)
  WHERE file_state = 'finalized' AND probe_state = 'valid' AND media_source_id IS NOT NULL;
`;

const MIGRATION_6 = `
ALTER TABLE application_preferences RENAME TO application_preferences_v5;
CREATE TABLE application_preferences (
  preference_key TEXT PRIMARY KEY
    CHECK (preference_key IN (
      'player.adapter-mode',
      'watchparty.buffering-policy',
      'player.cached-diagnostics',
      'companion.settings'
    )),
  value_json TEXT NOT NULL CHECK (length(value_json) BETWEEN 1 AND 16384),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO application_preferences(preference_key, value_json, updated_at)
  SELECT preference_key, value_json, updated_at FROM application_preferences_v5;
DROP TABLE application_preferences_v5;
`;

const MIGRATION_7 = `
ALTER TABLE application_preferences RENAME TO application_preferences_v6;
CREATE TABLE application_preferences (
  preference_key TEXT PRIMARY KEY
    CHECK (preference_key IN (
      'player.adapter-mode',
      'watchparty.buffering-policy',
      'watchparty.sync-offset',
      'player.cached-diagnostics',
      'companion.settings'
    )),
  value_json TEXT NOT NULL CHECK (length(value_json) BETWEEN 1 AND 16384),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT, WITHOUT ROWID;
INSERT INTO application_preferences(preference_key, value_json, updated_at)
  SELECT preference_key, value_json, updated_at FROM application_preferences_v6;
DROP TABLE application_preferences_v6;
`;

const MIGRATION_8 = `
CREATE TABLE smart_series_rules (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  series_name TEXT NOT NULL CHECK (length(series_name) BETWEEN 1 AND 1024),
  episode_limit INTEGER NOT NULL CHECK (episode_limit BETWEEN 1 AND 5),
  last_successful_check INTEGER CHECK (last_successful_check IS NULL OR last_successful_check >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) BETWEEN 1 AND 128),
  last_error_message TEXT CHECK (last_error_message IS NULL OR length(last_error_message) BETWEEN 1 AND 2048),
  last_error_at INTEGER CHECK (last_error_at IS NULL OR last_error_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (server_id, user_id, series_id),
  FOREIGN KEY (server_id, user_id) REFERENCES profiles(server_id, user_id) ON DELETE CASCADE,
  CHECK ((last_error_code IS NULL AND last_error_message IS NULL AND last_error_at IS NULL)
    OR (last_error_code IS NOT NULL AND last_error_message IS NOT NULL AND last_error_at IS NOT NULL))
) STRICT, WITHOUT ROWID;

CREATE TABLE smart_episode_skips (
  server_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (server_id, user_id, series_id, item_id),
  FOREIGN KEY (server_id, user_id, series_id)
    REFERENCES smart_series_rules(server_id, user_id, series_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
`;

// No Jellyfin foreign keys: IPTV must be usable before a server or profile exists.
const MIGRATION_9 = `
CREATE TABLE iptv_providers (
  provider_id TEXT PRIMARY KEY CHECK (length(provider_id) = 36),
  kind TEXT NOT NULL CHECK (kind IN ('xtream', 'm3u')),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  protected_configuration BLOB NOT NULL CHECK (length(protected_configuration) BETWEEN 1 AND 65536),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;
`;

const MIGRATION_10 = `
CREATE TABLE iptv_catalogue_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES iptv_providers(provider_id) ON DELETE CASCADE,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  completed_at INTEGER,
  UNIQUE(provider_id, snapshot_id)
) STRICT;
CREATE UNIQUE INDEX iptv_catalogue_active ON iptv_catalogue_snapshots(provider_id) WHERE published = 1;
CREATE TABLE iptv_catalogue_items (
  provider_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('live', 'movie', 'series')),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 512),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 1024),
  name_key TEXT NOT NULL,
  group_id TEXT,
  group_name TEXT,
  channel_number TEXT,
  PRIMARY KEY(snapshot_id, content_type, item_id),
  FOREIGN KEY(provider_id, snapshot_id) REFERENCES iptv_catalogue_snapshots(provider_id, snapshot_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX iptv_catalogue_browse ON iptv_catalogue_items(snapshot_id, content_type, name_key, item_id);
CREATE INDEX iptv_catalogue_groups ON iptv_catalogue_items(snapshot_id, content_type, group_id, name_key, item_id);
`;

const DOWNLOAD_TRANSITIONS: Record<DownloadJobState, ReadonlySet<DownloadJobState>> = {
  queued: new Set(["downloading", "paused", "failed", "cancelled"]),
  downloading: new Set(["paused", "completed", "failed", "cancelled"]),
  paused: new Set(["queued", "downloading", "failed", "cancelled"]),
  completed: new Set(),
  failed: new Set(["queued", "cancelled"]),
  cancelled: new Set(),
};

function db(): DatabaseSync {
  if (!database) throw new PersistenceWorkerError("PERSISTENCE_UNAVAILABLE", "Local data storage is unavailable.");
  return database;
}

function transaction<T>(operation: () => T): T {
  db().exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db().exec("COMMIT");
    return result;
  } catch (error) {
    try { db().exec("ROLLBACK"); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

function initialize(): PersistenceHealth {
  if (health) return health;
  try {
    database = new DatabaseSync(databasePath, {
      allowExtension: false,
      defensive: true,
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    db().exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;");
    db().prepare("PRAGMA journal_mode = WAL").get();
    const version = Number((db().prepare("PRAGMA user_version").get() as Record<string, unknown>).user_version ?? 0);
    if (version > DATABASE_SCHEMA_VERSION) {
      throw new PersistenceWorkerError("PERSISTENCE_SCHEMA_NEWER", "Local data was created by a newer application version.");
    }
    if (version < 1) {
      transaction(() => {
        db().exec(MIGRATION_1);
        db().exec("PRAGMA user_version = 1");
      });
    }
    if (version < 2) {
      transaction(() => {
        db().exec(MIGRATION_2);
        db().exec("PRAGMA user_version = 2");
      });
    }
    if (version < 3) {
      transaction(() => {
        db().exec(MIGRATION_3);
        db().exec("PRAGMA user_version = 3");
      });
    }
    if (version < 4) {
      transaction(() => {
        db().exec(MIGRATION_4);
        db().exec("PRAGMA user_version = 4");
      });
    }
    if (version < 5) {
      transaction(() => {
        db().exec(MIGRATION_5);
        db().exec("PRAGMA user_version = 5");
      });
    }
    if (version < 6) {
      transaction(() => {
        db().exec(MIGRATION_6);
        db().exec("PRAGMA user_version = 6");
      });
    }
    if (version < 7) {
      transaction(() => {
        db().exec(MIGRATION_7);
        db().exec("PRAGMA user_version = 7");
      });
    }
    if (version < 8) {
      transaction(() => {
        db().exec(MIGRATION_8);
        db().exec("PRAGMA user_version = 8");
      });
    }
    if (version < 9) {
      transaction(() => {
        db().exec(MIGRATION_9);
        db().exec("PRAGMA user_version = 9");
      });
    }
    if (version < 10) {
      transaction(() => {
        db().exec(MIGRATION_10);
        db().exec("PRAGMA user_version = 10");
      });
    }
    if (version < 11) transaction(() => {
      db().exec(`CREATE TABLE iptv_channel_favourites (
        provider_id TEXT NOT NULL REFERENCES iptv_providers(provider_id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL,
        PRIMARY KEY(provider_id, channel_id)
      ); PRAGMA user_version = 11;`);
    });
    db().prepare("DELETE FROM iptv_catalogue_snapshots WHERE published = 0").run();
    const now = Date.now();
    db().prepare(`
      UPDATE download_jobs
      SET state = 'paused', error_code = 'INTERRUPTED', error_message = 'Download paused after application restart.', updated_at = ?
      WHERE state = 'downloading'
    `).run(now);
    const quickCheck = String((db().prepare("PRAGMA quick_check").get() as Record<string, unknown>).quick_check ?? "");
    const foreignKeyProblems = db().prepare("PRAGMA foreign_key_check").all();
    if (quickCheck !== "ok" || foreignKeyProblems.length) {
      throw new PersistenceWorkerError("PERSISTENCE_CORRUPT", "Local data failed its integrity check.");
    }
    const journalMode = String((db().prepare("PRAGMA journal_mode").get() as Record<string, unknown>).journal_mode ?? "");
    const foreignKeys = Number((db().prepare("PRAGMA foreign_keys").get() as Record<string, unknown>).foreign_keys ?? 0) === 1;
    health = { schemaVersion: DATABASE_SCHEMA_VERSION, journalMode, foreignKeys, quickCheck: "ok", workerThreadId: threadId };
    return health;
  } catch (error) {
    try { database?.close(); } catch { /* Preserve the original error. */ }
    database = null;
    if (error instanceof PersistenceWorkerError) throw error;
    throw new PersistenceWorkerError("PERSISTENCE_CORRUPT", "Local data could not be opened safely.");
  }
}

function getApplicationPreference(
  key: Extract<PersistenceOperation, { kind: "getApplicationPreference" }>["key"],
): ApplicationPreferenceRecord | null {
  const row = db().prepare(`
    SELECT preference_key, value_json, updated_at
    FROM application_preferences WHERE preference_key = ?
  `).get(key) as Record<string, unknown> | undefined;
  return row ? { key, valueJson: String(row.value_json), updatedAt: Number(row.updated_at) } : null;
}

function setApplicationPreference(
  key: Extract<PersistenceOperation, { kind: "setApplicationPreference" }>["key"],
  valueJson: string,
  updatedAt: number,
): ApplicationPreferenceRecord {
  db().prepare(`
    INSERT INTO application_preferences(preference_key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(preference_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, valueJson, updatedAt);
  return { key, valueJson, updatedAt };
}

function upsertCatalogIdentity(input: Extract<PersistenceOperation, { kind: "upsertCatalogIdentity" }>["input"]): null {
  const now = Date.now();
  transaction(() => {
    db().prepare(`
      INSERT INTO servers(server_id, address, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(server_id) DO UPDATE SET address = excluded.address, name = excluded.name, updated_at = excluded.updated_at
    `).run(input.serverId, input.serverAddress, input.serverName, now, now);
    db().prepare(`
      INSERT INTO profiles(server_id, user_id, user_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(server_id, user_id) DO UPDATE SET user_name = excluded.user_name, updated_at = excluded.updated_at
    `).run(input.serverId, input.userId, input.userName, now, now);
  });
  return null;
}

function upsertMediaItem(input: Extract<PersistenceOperation, { kind: "upsertMediaItem" }>["input"]): null {
  const now = Date.now();
  const metadataJson = input.metadata === undefined ? null : input.metadata === null ? null : JSON.stringify(input.metadata);
  db().prepare(`
    INSERT INTO media_items(server_id, user_id, item_id, item_type, name, series_id, season_id, runtime_ticks, metadata_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(server_id, user_id, item_id) DO UPDATE SET
      item_type = excluded.item_type, name = excluded.name, series_id = excluded.series_id,
      season_id = excluded.season_id, runtime_ticks = excluded.runtime_ticks,
      metadata_json = COALESCE(excluded.metadata_json, media_items.metadata_json), updated_at = excluded.updated_at
  `).run(input.serverId, input.userId, input.itemId, input.itemType, input.name, input.seriesId, input.seasonId, input.runTimeTicks, metadataJson, now, now);
  return null;
}

function parseCachedJson<T>(value: unknown): T | null {
  if (typeof value !== "string" || !value) return null;
  try { return JSON.parse(value) as T; } catch { return null; }
}

function mediaItemRow(row: Record<string, unknown> | undefined): MediaItemRecord | null {
  if (!row) return null;
  return {
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    itemType: row.item_type as MediaItemRecord["itemType"],
    name: String(row.name),
    seriesId: row.series_id === null ? null : String(row.series_id),
    seasonId: row.season_id === null ? null : String(row.season_id),
    runTimeTicks: Number(row.runtime_ticks),
    metadata: parseCachedJson<NonNullable<MediaItemRecord["metadata"]>>(row.metadata_json),
    nextUp: parseCachedJson<NonNullable<MediaItemRecord["nextUp"]>>(row.next_up_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function getMediaItem(serverId: string, userId: string, itemId: string): MediaItemRecord | null {
  const row = db().prepare(`
    SELECT * FROM media_items WHERE server_id = ? AND user_id = ? AND item_id = ?
  `).get(serverId, userId, itemId) as Record<string, unknown> | undefined;
  return mediaItemRow(row);
}

function setMediaItemNextUp(serverId: string, userId: string, itemId: string, nextUp: Extract<PersistenceOperation, { kind: "setMediaItemNextUp" }>["nextUp"]): null {
  const result = db().prepare(`
    UPDATE media_items SET next_up_json = ?, updated_at = ?
    WHERE server_id = ? AND user_id = ? AND item_id = ?
  `).run(nextUp === null ? null : JSON.stringify(nextUp), Date.now(), serverId, userId, itemId);
  if (result.changes !== 1) throw new PersistenceWorkerError("MEDIA_ITEM_NOT_FOUND", "The cached media item no longer exists.");
  return null;
}

function upsertMediaSource(input: Extract<PersistenceOperation, { kind: "upsertMediaSource" }>["input"]): null {
  const now = Date.now();
  const diagnosticsJson = input.diagnostics === undefined ? null : input.diagnostics === null ? null : JSON.stringify(input.diagnostics);
  db().prepare(`
    INSERT INTO media_sources(server_id, user_id, item_id, media_source_id, container, expected_size, diagnostics_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(server_id, user_id, item_id, media_source_id) DO UPDATE SET
      container = excluded.container, expected_size = excluded.expected_size,
      diagnostics_json = COALESCE(excluded.diagnostics_json, media_sources.diagnostics_json), updated_at = excluded.updated_at
  `).run(input.serverId, input.userId, input.itemId, input.mediaSourceId, input.container, input.expectedSize, diagnosticsJson, now, now);
  return null;
}

function mediaSourceRow(row: Record<string, unknown> | undefined): MediaSourceRecord | null {
  if (!row) return null;
  return {
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    mediaSourceId: String(row.media_source_id),
    container: row.container === null ? null : String(row.container),
    expectedSize: row.expected_size === null ? null : Number(row.expected_size),
    diagnostics: parseCachedJson<NonNullable<MediaSourceRecord["diagnostics"]>>(row.diagnostics_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function getMediaSource(serverId: string, userId: string, itemId: string, mediaSourceId: string): MediaSourceRecord | null {
  return mediaSourceRow(db().prepare(`
    SELECT * FROM media_sources
    WHERE server_id = ? AND user_id = ? AND item_id = ? AND media_source_id = ?
  `).get(serverId, userId, itemId, mediaSourceId) as Record<string, unknown> | undefined);
}

function downloadRow(row: Record<string, unknown> | undefined): DownloadJobRecord | null {
  if (!row) return null;
  return {
    downloadId: String(row.download_id),
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    mediaSourceId: row.media_source_id === null ? null : String(row.media_source_id),
    origin: row.origin as DownloadJobRecord["origin"],
    state: row.state as DownloadJobRecord["state"],
    smartManaged: row.smart_managed === 1,
    keepDownloaded: row.keep_downloaded === 1,
    qualityProfile: row.quality_profile === null ? null : String(row.quality_profile),
    bytesDownloaded: Number(row.bytes_downloaded),
    expectedSize: row.expected_size === null ? null : Number(row.expected_size),
    retryCount: Number(row.retry_count),
    errorCode: row.error_code === null ? null : String(row.error_code),
    errorMessage: row.error_message === null ? null : String(row.error_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null ? null : Number(row.completed_at),
  };
}

function getDownload(downloadId: string): DownloadJobRecord | null {
  return downloadRow(db().prepare("SELECT * FROM download_jobs WHERE download_id = ?").get(downloadId) as Record<string, unknown> | undefined);
}

function getLocalVersionByDownload(downloadId: string): LocalVersionRecord | null {
  const row = db().prepare("SELECT * FROM local_versions WHERE download_id = ?").get(downloadId) as Record<string, unknown> | undefined;
  return row ? localVersionRow(row) : null;
}

function getDownloadBundle(downloadId: string): DownloadBundleRecord | null {
  const job = getDownload(downloadId);
  if (!job) return null;
  const item = getMediaItem(job.serverId, job.userId, job.itemId);
  if (!item) throw new PersistenceWorkerError("MEDIA_ITEM_NOT_FOUND", "The download media item no longer exists.");
  return {
    job,
    localVersion: getLocalVersionByDownload(downloadId),
    itemName: item.name,
    itemType: item.itemType,
    item,
    playbackHead: getPlaybackHead(job.serverId, job.userId, job.itemId),
  };
}

function listDownloadBundles(serverId: string, userId: string): DownloadBundleRecord[] {
  const rows = db().prepare(`
    SELECT download_id FROM download_jobs
    WHERE server_id = ? AND user_id = ?
    ORDER BY created_at DESC, download_id DESC
  `).all(serverId, userId) as Array<{ download_id: string }>;
  return rows.map((row) => getDownloadBundle(String(row.download_id))).filter((value): value is DownloadBundleRecord => value !== null);
}

function createDownload(input: Extract<PersistenceOperation, { kind: "createDownload" }>["input"]): DownloadJobRecord {
  const now = Date.now();
  db().prepare(`
    INSERT INTO download_jobs(
      download_id, server_id, user_id, item_id, media_source_id, origin, state, smart_managed, keep_downloaded,
      quality_profile, bytes_downloaded, expected_size, retry_count, error_code, error_message, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, 0, NULL, NULL, ?, ?, NULL)
  `).run(
    input.downloadId, input.serverId, input.userId, input.itemId, input.mediaSourceId, input.origin,
    input.smartManaged ? 1 : 0, input.keepDownloaded ? 1 : 0, input.qualityProfile, input.expectedSize, now, now,
  );
  return getDownload(input.downloadId)!;
}

function transitionDownload(input: Extract<PersistenceOperation, { kind: "transitionDownload" }>["input"]): DownloadJobRecord {
  const current = getDownload(input.downloadId);
  if (!current) throw new PersistenceWorkerError("DOWNLOAD_NOT_FOUND", "The download no longer exists.");
  if (input.state !== current.state && !DOWNLOAD_TRANSITIONS[current.state].has(input.state)) {
    throw new PersistenceWorkerError("INVALID_DOWNLOAD_TRANSITION", "That download state transition is not allowed.");
  }
  const bytes = input.bytesDownloaded ?? current.bytesDownloaded;
  const recoveringQueuedTransfer = current.state === "queued" && input.state === "downloading";
  if (bytes < current.bytesDownloaded && !recoveringQueuedTransfer) {
    throw new PersistenceWorkerError("INVALID_DOWNLOAD_PROGRESS", "Download progress cannot move backward.");
  }
  if (current.expectedSize !== null && bytes > current.expectedSize) throw new PersistenceWorkerError("INVALID_DOWNLOAD_PROGRESS", "Download progress exceeds the expected size.");
  if (input.state === "completed" && current.expectedSize !== null && bytes !== current.expectedSize) {
    throw new PersistenceWorkerError("DOWNLOAD_SIZE_MISMATCH", "The download cannot complete because its size does not match.");
  }
  const now = Date.now();
  const retryCount = current.state === "failed" && input.state === "queued" ? current.retryCount + 1 : current.retryCount;
  const errorCode = input.state === "failed" || input.state === "paused" ? (input.errorCode ?? current.errorCode) : null;
  const errorMessage = input.state === "failed" || input.state === "paused" ? (input.errorMessage ?? current.errorMessage) : null;
  db().prepare(`
    UPDATE download_jobs
    SET state = ?, bytes_downloaded = ?, retry_count = ?, error_code = ?, error_message = ?, updated_at = ?, completed_at = ?
    WHERE download_id = ?
  `).run(input.state, bytes, retryCount, errorCode, errorMessage, now, input.state === "completed" ? now : current.completedAt, input.downloadId);
  return getDownload(input.downloadId)!;
}

function localVersionRow(row: Record<string, unknown>): LocalVersionRecord {
  return {
    localVersionId: String(row.local_version_id),
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    mediaSourceId: row.media_source_id === null ? null : String(row.media_source_id),
    downloadId: row.download_id === null ? null : String(row.download_id),
    storageRoot: String(row.storage_root),
    localPath: String(row.local_path),
    pathKey: String(row.path_key),
    origin: row.origin as LocalVersionRecord["origin"],
    smartManaged: row.smart_managed === 1,
    keepDownloaded: row.keep_downloaded === 1,
    fileState: row.file_state as LocalVersionRecord["fileState"],
    probeState: row.probe_state as LocalVersionRecord["probeState"],
    expectedSize: row.expected_size === null ? null : Number(row.expected_size),
    actualSize: row.actual_size === null ? null : Number(row.actual_size),
    container: row.container === null ? null : String(row.container),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function getLocalVersion(localVersionId: string): LocalVersionRecord | null {
  const row = db().prepare("SELECT * FROM local_versions WHERE local_version_id = ?").get(localVersionId) as Record<string, unknown> | undefined;
  return row ? localVersionRow(row) : null;
}

function assertFinalizedVersion(probeState: string, actualSize: number | null, expectedSize: number | null): void {
  if (probeState !== "valid" || actualSize === null || (expectedSize !== null && expectedSize !== actualSize)) {
    throw new PersistenceWorkerError("LOCAL_VERSION_NOT_VERIFIED", "A local version cannot be finalized until size and media probing succeed.");
  }
}

function registerLocalVersion(input: Extract<PersistenceOperation, { kind: "registerLocalVersion" }>["input"]): LocalVersionRecord {
  if (input.fileState === "finalized") assertFinalizedVersion(input.probeState, input.actualSize, input.expectedSize);
  const now = Date.now();
  db().prepare(`
    INSERT INTO local_versions(
      local_version_id, server_id, user_id, item_id, media_source_id, download_id, storage_root, local_path, path_key,
      origin, smart_managed, keep_downloaded, file_state, probe_state, expected_size, actual_size, container, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.localVersionId, input.serverId, input.userId, input.itemId, input.mediaSourceId, input.downloadId,
    input.storageRoot, input.localPath, input.pathKey, input.origin, input.smartManaged ? 1 : 0, input.keepDownloaded ? 1 : 0,
    input.fileState, input.probeState, input.expectedSize, input.actualSize, input.container, now, now,
  );
  return getLocalVersion(input.localVersionId)!;
}

function createDownloadBundle(operation: Extract<PersistenceOperation, { kind: "createDownloadBundle" }>): DownloadBundleRecord {
  return transaction(() => {
    createDownload(operation.download);
    registerLocalVersion(operation.localVersion);
    return getDownloadBundle(operation.download.downloadId)!;
  });
}

function setDownloadKeep(downloadId: string, keepDownloaded: boolean): DownloadBundleRecord {
  return transaction(() => {
    const current = getDownloadBundle(downloadId);
    if (!current) throw new PersistenceWorkerError("DOWNLOAD_NOT_FOUND", "The download no longer exists.");
    const keep = keepDownloaded ? 1 : 0;
    const now = Date.now();
    db().prepare("UPDATE download_jobs SET keep_downloaded = ?, updated_at = ? WHERE download_id = ?")
      .run(keep, now, downloadId);
    db().prepare("UPDATE local_versions SET keep_downloaded = ?, updated_at = ? WHERE download_id = ?")
      .run(keep, now, downloadId);
    return getDownloadBundle(downloadId)!;
  });
}

function setDownloadSmartManaged(downloadId: string, smartManaged: boolean): DownloadBundleRecord {
  return transaction(() => {
    const current = getDownloadBundle(downloadId);
    if (!current) throw new PersistenceWorkerError("DOWNLOAD_NOT_FOUND", "The download no longer exists.");
    const managed = smartManaged ? 1 : 0;
    const now = Date.now();
    db().prepare("UPDATE download_jobs SET smart_managed = ?, updated_at = ? WHERE download_id = ?")
      .run(managed, now, downloadId);
    db().prepare("UPDATE local_versions SET smart_managed = ?, updated_at = ? WHERE download_id = ?")
      .run(managed, now, downloadId);
    return getDownloadBundle(downloadId)!;
  });
}

function setDownloadExpectedSize(downloadId: string, expectedSize: number): DownloadBundleRecord {
  return transaction(() => {
    const current = getDownloadBundle(downloadId);
    if (!current) throw new PersistenceWorkerError("DOWNLOAD_NOT_FOUND", "The download no longer exists.");
    if (current.job.bytesDownloaded > expectedSize) {
      throw new PersistenceWorkerError("INVALID_DOWNLOAD_PROGRESS", "The expected size is smaller than downloaded progress.");
    }
    const now = Date.now();
    db().prepare("UPDATE download_jobs SET expected_size = ?, updated_at = ? WHERE download_id = ?")
      .run(expectedSize, now, downloadId);
    db().prepare("UPDATE local_versions SET expected_size = ?, updated_at = ? WHERE download_id = ?")
      .run(expectedSize, now, downloadId);
    return getDownloadBundle(downloadId)!;
  });
}

function updateLocalVersion(input: Extract<PersistenceOperation, { kind: "updateLocalVersion" }>["input"]): LocalVersionRecord {
  const current = getLocalVersion(input.localVersionId);
  if (!current) throw new PersistenceWorkerError("LOCAL_VERSION_NOT_FOUND", "The local version no longer exists.");
  if (input.fileState === "finalized") assertFinalizedVersion(input.probeState, input.actualSize, current.expectedSize);
  db().prepare(`
    UPDATE local_versions SET file_state = ?, probe_state = ?, actual_size = ?, updated_at = ? WHERE local_version_id = ?
  `).run(input.fileState, input.probeState, input.actualSize, Date.now(), input.localVersionId);
  return getLocalVersion(input.localVersionId)!;
}

function listLocalVersions(serverId: string, userId: string, itemId: string): LocalVersionRecord[] {
  return (db().prepare(`
    SELECT * FROM local_versions WHERE server_id = ? AND user_id = ? AND item_id = ? ORDER BY created_at, local_version_id
  `).all(serverId, userId, itemId) as Record<string, unknown>[]).map(localVersionRow);
}

function smartSeriesRow(row: Record<string, unknown> | undefined): SmartSeriesRecord | null {
  if (!row) return null;
  return {
    serverId: String(row.server_id),
    userId: String(row.user_id),
    seriesId: String(row.series_id),
    seriesName: String(row.series_name),
    episodeLimit: Number(row.episode_limit),
    lastSuccessfulCheck: row.last_successful_check === null ? null : Number(row.last_successful_check),
    lastErrorCode: row.last_error_code === null ? null : String(row.last_error_code),
    lastErrorMessage: row.last_error_message === null ? null : String(row.last_error_message),
    lastErrorAt: row.last_error_at === null ? null : Number(row.last_error_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function upsertSmartSeries(input: Extract<PersistenceOperation, { kind: "upsertSmartSeries" }>["input"]): SmartSeriesRecord {
  const now = Date.now();
  db().prepare(`
    INSERT INTO smart_series_rules(
      server_id, user_id, series_id, series_name, episode_limit,
      last_successful_check, last_error_code, last_error_message, last_error_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
    ON CONFLICT(server_id, user_id, series_id) DO UPDATE SET
      series_name = excluded.series_name,
      episode_limit = excluded.episode_limit,
      updated_at = excluded.updated_at
  `).run(input.serverId, input.userId, input.seriesId, input.seriesName, input.episodeLimit, now, now);
  return smartSeriesRow(db().prepare(`
    SELECT * FROM smart_series_rules WHERE server_id = ? AND user_id = ? AND series_id = ?
  `).get(input.serverId, input.userId, input.seriesId) as Record<string, unknown> | undefined)!;
}

function listSmartSeries(serverId: string, userId: string): SmartSeriesRecord[] {
  return (db().prepare(`
    SELECT * FROM smart_series_rules
    WHERE server_id = ? AND user_id = ?
    ORDER BY series_name COLLATE NOCASE, series_id
  `).all(serverId, userId) as Record<string, unknown>[])
    .map((row) => smartSeriesRow(row)!)
    .filter(Boolean);
}

function recordSmartSeriesCheck(
  serverId: string,
  userId: string,
  seriesId: string,
  result: Extract<PersistenceOperation, { kind: "recordSmartSeriesCheck" }>["result"],
): SmartSeriesRecord {
  const updatedAt = result.success ? result.checkedAt : result.errorAt;
  const update = result.success
    ? db().prepare(`
      UPDATE smart_series_rules
      SET last_successful_check = ?, last_error_code = NULL, last_error_message = NULL,
        last_error_at = NULL, updated_at = ?
      WHERE server_id = ? AND user_id = ? AND series_id = ?
    `).run(result.checkedAt, updatedAt, serverId, userId, seriesId)
    : db().prepare(`
      UPDATE smart_series_rules
      SET last_error_code = ?, last_error_message = ?, last_error_at = ?, updated_at = ?
      WHERE server_id = ? AND user_id = ? AND series_id = ?
    `).run(result.errorCode, result.errorMessage, result.errorAt, updatedAt, serverId, userId, seriesId);
  if (update.changes !== 1) throw new PersistenceWorkerError("SMART_SERIES_NOT_FOUND", "That followed series no longer exists.");
  return smartSeriesRow(db().prepare(`
    SELECT * FROM smart_series_rules WHERE server_id = ? AND user_id = ? AND series_id = ?
  `).get(serverId, userId, seriesId) as Record<string, unknown> | undefined)!;
}

function addSmartEpisodeSkip(serverId: string, userId: string, seriesId: string, itemId: string): null {
  db().prepare(`
    INSERT INTO smart_episode_skips(server_id, user_id, series_id, item_id, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(server_id, user_id, series_id, item_id) DO NOTHING
  `).run(serverId, userId, seriesId, itemId, Date.now());
  return null;
}

function listSmartEpisodeSkips(serverId: string, userId: string, seriesId: string): string[] {
  return (db().prepare(`
    SELECT item_id FROM smart_episode_skips
    WHERE server_id = ? AND user_id = ? AND series_id = ?
    ORDER BY created_at, item_id
  `).all(serverId, userId, seriesId) as Array<{ item_id: string }>).map((row) => String(row.item_id));
}

function deleteSmartSeries(serverId: string, userId: string, seriesId: string): null {
  db().prepare("DELETE FROM smart_series_rules WHERE server_id = ? AND user_id = ? AND series_id = ?")
    .run(serverId, userId, seriesId);
  return null;
}

function unfollowSmartSeriesKeep(serverId: string, userId: string, seriesId: string): null {
  return transaction(() => {
    const now = Date.now();
    const itemIds = db().prepare(`
      SELECT item_id FROM media_items WHERE server_id = ? AND user_id = ? AND series_id = ?
    `).all(serverId, userId, seriesId) as Array<{ item_id: string }>;
    for (const { item_id: itemId } of itemIds) {
      db().prepare(`
        UPDATE download_jobs SET smart_managed = 0, updated_at = ?
        WHERE server_id = ? AND user_id = ? AND item_id = ? AND smart_managed = 1
      `).run(now, serverId, userId, itemId);
      db().prepare(`
        UPDATE local_versions SET smart_managed = 0, updated_at = ?
        WHERE server_id = ? AND user_id = ? AND item_id = ? AND smart_managed = 1
      `).run(now, serverId, userId, itemId);
    }
    db().prepare("DELETE FROM smart_series_rules WHERE server_id = ? AND user_id = ? AND series_id = ?")
      .run(serverId, userId, seriesId);
    return null;
  });
}

function playbackRevisionRow(row: Record<string, unknown>): PlaybackRevisionRecord {
  const reportKind = row.report_kind === null || row.report_kind === undefined
    ? null
    : row.report_kind as NonNullable<PlaybackRevisionRecord["report"]>["kind"];
  return {
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    localRevision: Number(row.local_revision),
    actionKind: row.action_kind as PlaybackRevisionRecord["actionKind"],
    positionTicks: Number(row.position_ticks),
    watched: row.watched === 1,
    report: reportKind === null ? null : {
      kind: reportKind,
      mediaSourceId: String(row.report_media_source_id),
      playMethod: row.report_play_method as NonNullable<PlaybackRevisionRecord["report"]>["playMethod"],
      playSessionId: String(row.report_play_session_id),
      paused: row.report_paused === 1,
      canSeek: row.report_can_seek === 1,
      audioStreamIndex: row.report_audio_stream_index === null ? null : Number(row.report_audio_stream_index),
      subtitleStreamIndex: row.report_subtitle_stream_index === null ? null : Number(row.report_subtitle_stream_index),
      conflictPolicy: row.report_conflict_policy === "explicit" ? "explicit" : "automatic",
    },
    completionEvent: row.completion_event === 1,
    occurredAt: Number(row.occurred_at),
    syncState: row.sync_state as PlaybackRevisionRecord["syncState"],
    attemptCount: Number(row.attempt_count),
    lastError: row.last_error === null ? null : String(row.last_error),
    syncedAt: row.synced_at === null ? null : Number(row.synced_at),
  };
}

function playbackHeadRow(row: Record<string, unknown> | undefined): PlaybackHeadRecord | null {
  if (!row) return null;
  return {
    serverId: String(row.server_id),
    userId: String(row.user_id),
    itemId: String(row.item_id),
    latestRevision: Number(row.latest_revision),
    conflictPolicy: row.effective_conflict_policy === "explicit" ? "explicit" : "automatic",
    actionKind: row.action_kind as PlaybackHeadRecord["actionKind"],
    positionTicks: Number(row.position_ticks),
    watched: row.watched === 1,
    occurredAt: Number(row.occurred_at),
    lastSucceededRevision: Number(row.last_succeeded_revision),
    lastSucceededPositionTicks: Number(row.last_succeeded_position_ticks),
    lastSucceededWatched: row.last_succeeded_watched === 1,
    updatedAt: Number(row.updated_at),
  };
}

function getPlaybackHead(serverId: string, userId: string, itemId: string): PlaybackHeadRecord | null {
  return playbackHeadRow(db().prepare(`
    SELECT playback_heads.*,
      CASE WHEN EXISTS (
        SELECT 1 FROM playback_revisions
        WHERE playback_revisions.server_id = playback_heads.server_id
          AND playback_revisions.user_id = playback_heads.user_id
          AND playback_revisions.item_id = playback_heads.item_id
          AND playback_revisions.local_revision > playback_heads.last_succeeded_revision
          AND playback_revisions.sync_state IN ('pending', 'failed')
          AND (
            playback_revisions.report_conflict_policy = 'explicit'
            OR (
              playback_revisions.report_conflict_policy IS NULL
              AND playback_revisions.action_kind <> 'progress'
            )
          )
      ) THEN 'explicit' ELSE 'automatic' END AS effective_conflict_policy
    FROM playback_heads
    WHERE playback_heads.server_id = ? AND playback_heads.user_id = ? AND playback_heads.item_id = ?
  `).get(serverId, userId, itemId) as Record<string, unknown> | undefined);
}

function listOfflinePlayableItems(serverId: string, userId: string): OfflinePlayableRecord[] {
  const rows = db().prepare(`
    WITH ranked AS (
      SELECT local_versions.*,
        ROW_NUMBER() OVER (
          PARTITION BY server_id, user_id, item_id
          ORDER BY (download_id IS NOT NULL) ASC, keep_downloaded DESC, updated_at DESC, local_version_id DESC
        ) AS preference_rank
      FROM local_versions
      WHERE server_id = ? AND user_id = ?
        AND file_state = 'finalized' AND probe_state = 'valid' AND media_source_id IS NOT NULL
    )
    SELECT * FROM ranked WHERE preference_rank = 1
    ORDER BY updated_at DESC, local_version_id DESC
  `).all(serverId, userId) as Record<string, unknown>[];
  return rows.map((row) => {
    const local = localVersionRow(row);
    const item = getMediaItem(serverId, userId, local.itemId);
    if (!item) throw new PersistenceWorkerError("MEDIA_ITEM_NOT_FOUND", "The cached local media item no longer exists.");
    return {
      item,
      mediaSource: local.mediaSourceId ? getMediaSource(serverId, userId, local.itemId, local.mediaSourceId) : null,
      playbackHead: getPlaybackHead(serverId, userId, local.itemId),
      downloaded: local.downloadId !== null,
      updatedAt: local.updatedAt,
    };
  });
}

function recordPlaybackRevision(input: Extract<PersistenceOperation, { kind: "recordPlaybackRevision" }>["input"]): PlaybackRevisionRecord {
  return transaction(() => {
    const head = getPlaybackHead(input.serverId, input.userId, input.itemId);
    const revision = (head?.latestRevision ?? 0) + 1;
    const completionEvent = input.actionKind === "completed";
    db().prepare(`
      INSERT INTO playback_revisions(
        server_id, user_id, item_id, local_revision, action_kind, position_ticks, watched, completion_event,
        occurred_at, sync_state, attempt_count, last_error, synced_at,
        report_kind, report_media_source_id, report_play_method, report_play_session_id,
        report_paused, report_can_seek, report_audio_stream_index, report_subtitle_stream_index,
        report_conflict_policy
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.serverId, input.userId, input.itemId, revision, input.actionKind, input.positionTicks,
      input.watched ? 1 : 0, completionEvent ? 1 : 0, input.occurredAt,
      input.report?.kind ?? null,
      input.report?.mediaSourceId ?? null,
      input.report?.playMethod ?? null,
      input.report?.playSessionId ?? null,
      input.report ? (input.report.paused ? 1 : 0) : null,
      input.report ? (input.report.canSeek ? 1 : 0) : null,
      input.report?.audioStreamIndex ?? null,
      input.report?.subtitleStreamIndex ?? null,
      input.report?.conflictPolicy ?? null,
    );
    db().prepare(`
      INSERT INTO playback_heads(
        server_id, user_id, item_id, latest_revision, action_kind, position_ticks, watched, occurred_at,
        last_succeeded_revision, last_succeeded_position_ticks, last_succeeded_watched, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
      ON CONFLICT(server_id, user_id, item_id) DO UPDATE SET
        latest_revision = excluded.latest_revision, action_kind = excluded.action_kind,
        position_ticks = excluded.position_ticks, watched = excluded.watched,
        occurred_at = excluded.occurred_at, updated_at = excluded.updated_at
    `).run(
      input.serverId, input.userId, input.itemId, revision, input.actionKind, input.positionTicks,
      input.watched ? 1 : 0, input.occurredAt, Date.now(),
    );
    const row = db().prepare(`
      SELECT * FROM playback_revisions WHERE server_id = ? AND user_id = ? AND item_id = ? AND local_revision = ?
    `).get(input.serverId, input.userId, input.itemId, revision) as Record<string, unknown>;
    return playbackRevisionRow(row);
  });
}

function listPendingProgressForIdentity(serverId: string, userId: string, limit: number): PlaybackRevisionRecord[] {
  return (db().prepare(`
      SELECT * FROM playback_revisions
      WHERE server_id = ? AND user_id = ? AND sync_state IN ('pending', 'failed')
      ORDER BY occurred_at, item_id, local_revision
      LIMIT ?
    `).all(serverId, userId, limit) as Record<string, unknown>[]).map(playbackRevisionRow);
}

function listPendingProgress(limit: number): PlaybackRevisionRecord[] {
  return (db().prepare(`
      SELECT * FROM playback_revisions
      WHERE sync_state IN ('pending', 'failed')
      ORDER BY occurred_at, server_id, user_id, item_id, local_revision
      LIMIT ?
    `).all(limit) as Record<string, unknown>[]).map(playbackRevisionRow);
}

function markProgressSucceeded(serverId: string, userId: string, itemId: string, localRevision: number, syncedAt: number): null {
  transaction(() => {
    const revision = db().prepare(`
      SELECT * FROM playback_revisions WHERE server_id = ? AND user_id = ? AND item_id = ? AND local_revision = ?
    `).get(serverId, userId, itemId, localRevision) as Record<string, unknown> | undefined;
    if (!revision) throw new PersistenceWorkerError("PROGRESS_REVISION_NOT_FOUND", "The playback revision no longer exists.");
    db().prepare(`
      UPDATE playback_revisions SET sync_state = 'succeeded', attempt_count = attempt_count + 1,
        synced_at = ?, last_error = NULL
      WHERE server_id = ? AND user_id = ? AND item_id = ? AND local_revision = ?
    `).run(syncedAt, serverId, userId, itemId, localRevision);
    db().prepare(`
      UPDATE playback_heads SET
        last_succeeded_revision = CASE WHEN ? > last_succeeded_revision THEN ? ELSE last_succeeded_revision END,
        last_succeeded_position_ticks = CASE WHEN ? > last_succeeded_revision THEN ? ELSE last_succeeded_position_ticks END,
        last_succeeded_watched = CASE WHEN ? > last_succeeded_revision THEN ? ELSE last_succeeded_watched END,
        updated_at = ?
      WHERE server_id = ? AND user_id = ? AND item_id = ?
    `).run(
      localRevision, localRevision,
      localRevision, Number(revision.position_ticks),
      localRevision, revision.watched === 1 ? 1 : 0,
      Date.now(), serverId, userId, itemId,
    );
  });
  return null;
}

function markProgressFailed(serverId: string, userId: string, itemId: string, localRevision: number, error: string): PlaybackRevisionRecord {
  const result = db().prepare(`
    UPDATE playback_revisions SET sync_state = 'failed', attempt_count = attempt_count + 1,
      last_error = ?, synced_at = NULL
    WHERE server_id = ? AND user_id = ? AND item_id = ? AND local_revision = ?
      AND sync_state IN ('pending', 'failed')
    RETURNING *
  `).get(error, serverId, userId, itemId, localRevision) as Record<string, unknown> | undefined;
  if (!result) throw new PersistenceWorkerError("PROGRESS_REVISION_NOT_PENDING", "The playback revision is no longer pending synchronization.");
  return playbackRevisionRow(result);
}

function markPlaybackSuperseded(serverId: string, userId: string, itemId: string, localRevision: number): PlaybackRevisionRecord {
  const result = db().prepare(`
    UPDATE playback_revisions SET sync_state = 'superseded', last_error = NULL, synced_at = NULL
    WHERE server_id = ? AND user_id = ? AND item_id = ? AND local_revision = ?
      AND sync_state IN ('pending', 'failed')
    RETURNING *
  `).get(serverId, userId, itemId, localRevision) as Record<string, unknown> | undefined;
  if (!result) throw new PersistenceWorkerError("PROGRESS_REVISION_NOT_SUPERSEDABLE", "The playback revision is no longer pending synchronization.");
  return playbackRevisionRow(result);
}

function listPlaybackHeadsForSeries(serverId: string, userId: string, seriesId: string): PlaybackHeadRecord[] {
  return (db().prepare(`
    SELECT playback_heads.* FROM playback_heads
    INNER JOIN media_items USING (server_id, user_id, item_id)
    WHERE playback_heads.server_id = ? AND playback_heads.user_id = ? AND media_items.series_id = ?
    ORDER BY playback_heads.item_id
  `).all(serverId, userId, seriesId) as Record<string, unknown>[])
    .map((row) => playbackHeadRow(row))
    .filter((head): head is PlaybackHeadRecord => head !== null);
}

function iptvProviderRow(row: Record<string, unknown>): IptvProviderRecord {
  return {
    providerId: String(row.provider_id), kind: row.kind as IptvProviderRecord["kind"], name: String(row.name),
    protectedConfiguration: row.protected_configuration as Uint8Array,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

function iptvCatalogue(operation: IptvCatalogueOperation): unknown {
  // Keep this equivalent to isIptvProviderHeading. Apply before counting/paging,
  // including existing snapshots, so headings never consume a channel slot.
  const playable = "(content_type <> 'live' OR name NOT GLOB '###*###')";
  const providerId = operation.providerId;
  if (operation.action === "favourite") {
    if (operation.favourite) {
      db().prepare(`INSERT OR IGNORE INTO iptv_channel_favourites(provider_id,channel_id)
        SELECT provider_id,item_id FROM iptv_catalogue_items WHERE provider_id=? AND content_type='live' AND item_id=?
        AND snapshot_id IN (SELECT snapshot_id FROM iptv_catalogue_snapshots WHERE provider_id=? AND published=1)`).run(providerId, operation.channelId, providerId);
    } else db().prepare("DELETE FROM iptv_channel_favourites WHERE provider_id=? AND channel_id=?").run(providerId, operation.channelId);
    return null;
  }
  if (operation.action === "begin") {
    db().prepare("INSERT INTO iptv_catalogue_snapshots(snapshot_id,provider_id) VALUES (?,?)").run(operation.snapshotId, providerId);
    return null;
  }
  if (operation.action === "discard") {
    db().prepare("DELETE FROM iptv_catalogue_snapshots WHERE provider_id=? AND snapshot_id=? AND published=0").run(providerId, operation.snapshotId);
    return null;
  }
  if (operation.action === "batch") {
    if (!db().prepare("SELECT 1 FROM iptv_catalogue_snapshots WHERE provider_id=? AND snapshot_id=? AND published=0").get(providerId, operation.snapshotId)) {
      throw new PersistenceWorkerError("IPTV_SNAPSHOT_STALE", "The catalogue import is no longer active.");
    }
    return transaction(() => {
      const insert = db().prepare(`INSERT INTO iptv_catalogue_items(provider_id,snapshot_id,content_type,item_id,name,name_key,group_id,group_name,channel_number)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(snapshot_id,content_type,item_id) DO NOTHING`);
      for (const item of operation.items) insert.run(providerId, operation.snapshotId, item.contentType, item.itemId, item.name, item.nameKey, item.groupId, item.groupName, item.channelNumber);
      return null;
    });
  }
  if (operation.action === "publish") return transaction(() => {
    if (!db().prepare("SELECT 1 FROM iptv_catalogue_snapshots WHERE provider_id=? AND snapshot_id=? AND published=0").get(providerId, operation.snapshotId)) {
      throw new PersistenceWorkerError("IPTV_SNAPSHOT_STALE", "The catalogue import is no longer active.");
    }
    db().prepare("UPDATE iptv_catalogue_snapshots SET published=0 WHERE provider_id=?").run(providerId);
    db().prepare("UPDATE iptv_catalogue_snapshots SET published=1,completed_at=? WHERE provider_id=? AND snapshot_id=?").run(operation.completedAt, providerId, operation.snapshotId);
    return null;
  });
  const active = db().prepare("SELECT snapshot_id,completed_at FROM iptv_catalogue_snapshots WHERE provider_id=? AND published=1").get(providerId);
  if (operation.action === "status") {
    if (!active) return null;
    const counts = { live: 0, movie: 0, series: 0 };
    for (const row of db().prepare(`SELECT content_type,COUNT(*) AS count FROM iptv_catalogue_items WHERE snapshot_id=? AND ${playable} GROUP BY content_type`).all(String(active.snapshot_id))) {
      counts[row.content_type as keyof typeof counts] = Number(row.count);
    }
    return { snapshotId: String(active.snapshot_id), completedAt: Number(active.completed_at), counts };
  }
  if (operation.action === "item") {
    if (!active) return null;
    const row = db().prepare("SELECT * FROM iptv_catalogue_items WHERE snapshot_id=? AND content_type=? AND item_id=?").get(String(active.snapshot_id), operation.contentType, operation.itemId);
    return row ? { contentType: row.content_type, itemId: row.item_id, name: row.name, nameKey: row.name_key, groupId: row.group_id, groupName: row.group_name, channelNumber: row.channel_number } : null;
  }
  if (operation.action === "groups") {
    if (!active) return [];
    return db().prepare(`SELECT group_id,MAX(group_name) AS name,COUNT(*) AS count FROM iptv_catalogue_items
      WHERE snapshot_id=? AND content_type=? AND ${playable} AND group_id IS NOT NULL GROUP BY group_id ORDER BY name,group_id LIMIT 10000`)
      .all(String(active.snapshot_id), operation.contentType).map((row) => ({ id: String(row.group_id), name: String(row.name ?? row.group_id), count: Number(row.count) }));
  }
  const favourite = "(content_type='live' AND EXISTS (SELECT 1 FROM iptv_channel_favourites f WHERE f.provider_id=iptv_catalogue_items.provider_id AND f.channel_id=iptv_catalogue_items.item_id))";
  const selectRows = `SELECT content_type,item_id,name,name_key,group_id,group_name,channel_number,${favourite} AS favourite FROM iptv_catalogue_items`;
  if (operation.action === "searchLive") {
    if (!active || !operation.terms.length) return [];
    const names = operation.terms.map(() => "instr(name_key, ?) > 0").join(" OR ");
    return db().prepare(`${selectRows} WHERE provider_id=? AND snapshot_id=? AND content_type='live' AND ${playable}
      AND (${names}) ORDER BY favourite DESC,name_key,item_id LIMIT ?`)
      .all(providerId, String(active.snapshot_id), ...operation.terms, operation.limit).map(iptvCatalogueRow);
  }
  if (!active || active.snapshot_id !== operation.snapshotId) throw new PersistenceWorkerError("IPTV_SNAPSHOT_STALE", "The catalogue changed. Search again.");
  const clauses = ["provider_id=?", "snapshot_id=?", "content_type=?", playable];
  if (operation.favouritesOnly) clauses.push(favourite);
  const values: Array<string | number> = [providerId, operation.snapshotId, operation.contentType];
  if (operation.groupId !== null) { clauses.push("group_id=?"); values.push(operation.groupId); }
  if (operation.query) {
    clauses.push("(name_key LIKE ? ESCAPE '\\' OR channel_number LIKE ? ESCAPE '\\' OR item_id IN (SELECT value FROM json_each(?)))");
    const query = `%${operation.query.replace(/[\\%_]/g, "\\$&")}%`;
    values.push(query, query, JSON.stringify(operation.programmeChannelIds ?? []));
  }
  if (operation.afterName !== null) {
    if (operation.contentType === "live") {
      clauses.push(`(-${favourite},name_key,item_id) > (?,?,?)`);
      values.push(operation.afterFavourite ? -1 : 0, operation.afterName, operation.afterId ?? "");
    } else {
      clauses.push("(name_key,item_id) > (?,?)"); values.push(operation.afterName, operation.afterId ?? "");
    }
  }
  const order = operation.contentType === "live" ? "favourite DESC,name_key,item_id" : "name_key,item_id";
  return db().prepare(`${selectRows}
    WHERE ${clauses.join(" AND ")} ORDER BY ${order} LIMIT ?`).all(...values, operation.limit)
    .map(iptvCatalogueRow);
}

function iptvCatalogueRow(row: Record<string, unknown>): IptvCatalogueRecord {
  return {
    contentType: row.content_type as IptvCatalogueRecord["contentType"], itemId: String(row.item_id), name: String(row.name),
    nameKey: String(row.name_key), groupId: row.group_id === null ? null : String(row.group_id),
    groupName: row.group_name === null ? null : String(row.group_name), channelNumber: row.channel_number === null ? null : String(row.channel_number),
    favourite: Boolean(row.favourite),
  };
}

function execute(operation: PersistenceOperation): unknown {
  if (operation.kind === "initialize") return initialize();
  if (operation.kind === "close") {
    database?.close();
    database = null;
    health = null;
    return null;
  }
  initialize();
  switch (operation.kind) {
    case "iptvCatalogue": return iptvCatalogue(operation.operation);
    case "insertIptvProvider": {
      const record = operation.record;
      db().prepare(`INSERT INTO iptv_providers(provider_id, kind, name, protected_configuration, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(record.providerId, record.kind, record.name, record.protectedConfiguration, record.createdAt, record.updatedAt);
      return null;
    }
    case "getIptvProvider": {
      const row = db().prepare("SELECT * FROM iptv_providers WHERE provider_id = ?").get(operation.providerId);
      return row ? iptvProviderRow(row) : null;
    }
    case "listIptvProviders": return db().prepare("SELECT provider_id, kind, name FROM iptv_providers ORDER BY created_at, provider_id").all()
      .map((row) => ({ providerId: String(row.provider_id), kind: String(row.kind), name: String(row.name) }));
    case "deleteIptvProvider": db().prepare("DELETE FROM iptv_providers WHERE provider_id = ?").run(operation.providerId); return null;
    case "rotateIptvProviderProtection": db().prepare(`UPDATE iptv_providers SET protected_configuration = ?, updated_at = MAX(updated_at, ?)
      WHERE provider_id = ?`).run(operation.protectedConfiguration, operation.updatedAt, operation.providerId); return null;
    case "getApplicationPreference": return getApplicationPreference(operation.key);
    case "setApplicationPreference": return setApplicationPreference(operation.key, operation.valueJson, operation.updatedAt);
    case "upsertCatalogIdentity": return upsertCatalogIdentity(operation.input);
    case "upsertMediaItem": return upsertMediaItem(operation.input);
    case "getMediaItem": return getMediaItem(operation.serverId, operation.userId, operation.itemId);
    case "setMediaItemNextUp": return setMediaItemNextUp(operation.serverId, operation.userId, operation.itemId, operation.nextUp);
    case "upsertMediaSource": return upsertMediaSource(operation.input);
    case "getMediaSource": return getMediaSource(operation.serverId, operation.userId, operation.itemId, operation.mediaSourceId);
    case "createDownload": return createDownload(operation.input);
    case "createDownloadBundle": return createDownloadBundle(operation);
    case "transitionDownload": return transitionDownload(operation.input);
    case "getDownload": return getDownload(operation.downloadId);
    case "getDownloadBundle": return getDownloadBundle(operation.downloadId);
    case "listDownloadBundles": return listDownloadBundles(operation.serverId, operation.userId);
    case "setDownloadKeep": return setDownloadKeep(operation.downloadId, operation.keepDownloaded);
    case "setDownloadSmartManaged": return setDownloadSmartManaged(operation.downloadId, operation.smartManaged);
    case "setDownloadExpectedSize": return setDownloadExpectedSize(operation.downloadId, operation.expectedSize);
    case "registerLocalVersion": return registerLocalVersion(operation.input);
    case "updateLocalVersion": return updateLocalVersion(operation.input);
    case "listLocalVersions": return listLocalVersions(operation.serverId, operation.userId, operation.itemId);
    case "listOfflinePlayableItems": return listOfflinePlayableItems(operation.serverId, operation.userId);
    case "upsertSmartSeries": return upsertSmartSeries(operation.input);
    case "listSmartSeries": return listSmartSeries(operation.serverId, operation.userId);
    case "recordSmartSeriesCheck": return recordSmartSeriesCheck(
      operation.serverId, operation.userId, operation.seriesId, operation.result,
    );
    case "addSmartEpisodeSkip": return addSmartEpisodeSkip(
      operation.serverId, operation.userId, operation.seriesId, operation.itemId,
    );
    case "listSmartEpisodeSkips": return listSmartEpisodeSkips(
      operation.serverId, operation.userId, operation.seriesId,
    );
    case "deleteSmartSeries": return deleteSmartSeries(operation.serverId, operation.userId, operation.seriesId);
    case "unfollowSmartSeriesKeep": return unfollowSmartSeriesKeep(
      operation.serverId, operation.userId, operation.seriesId,
    );
    case "recordPlaybackRevision": return recordPlaybackRevision(operation.input);
    case "getPlaybackHead": return getPlaybackHead(operation.serverId, operation.userId, operation.itemId);
    case "listPlaybackHeadsForSeries": return listPlaybackHeadsForSeries(
      operation.serverId, operation.userId, operation.seriesId,
    );
    case "listPendingProgress": return listPendingProgress(operation.limit);
    case "listPendingProgressForIdentity": return listPendingProgressForIdentity(
      operation.serverId, operation.userId, operation.limit,
    );
    case "markProgressSucceeded": return markProgressSucceeded(
      operation.serverId, operation.userId, operation.itemId, operation.localRevision, operation.syncedAt,
    );
    case "markProgressFailed": return markProgressFailed(
      operation.serverId, operation.userId, operation.itemId, operation.localRevision, operation.error,
    );
    case "markPlaybackSuperseded": return markPlaybackSuperseded(
      operation.serverId, operation.userId, operation.itemId, operation.localRevision,
    );
    case "health": return health;
  }
}

function safeError(error: unknown): { code: string; message: string } {
  if (error instanceof PersistenceWorkerError) return { code: error.code, message: error.message };
  const code = String((error as { code?: unknown })?.code ?? "");
  const internalMessage = String((error as { message?: unknown })?.message ?? "");
  if (/CONSTRAINT/.test(code) || /constraint|unique/i.test(internalMessage)) {
    return { code: "PERSISTENCE_CONSTRAINT", message: "Local data conflicts with an existing record." };
  }
  if (/CORRUPT|NOTADB/.test(code) || /not a database|malformed/i.test(internalMessage)) {
    return { code: "PERSISTENCE_CORRUPT", message: "Local data failed its integrity check." };
  }
  return { code: "PERSISTENCE_ERROR", message: "Local data could not be saved." };
}

port.on("message", (request: PersistenceRequest) => {
  let response: PersistenceResponse;
  try {
    response = { id: request.id, ok: true, result: execute(request.operation) };
  } catch (error) {
    response = { id: request.id, ok: false, error: safeError(error) };
  }
  port.postMessage(response);
  if (request.operation.kind === "close") port.close();
});
