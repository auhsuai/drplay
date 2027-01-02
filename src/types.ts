import type { RootCapabilities, RootSource } from "./utils/rootFolders";
import type { SportsFixtureRow } from "./db/types";

/**
 * A playable media item — an audio track OR a video file (Phase A), or the
 * audio half of a Drive item. The minimal contract every consumer agrees on:
 * identity, display title/artist, and where the stream comes from.
 *
 * The media kind is NOT a field: it is derived from `originalName` (else
 * `title`) via `classifyMediaKind` (src/utils/mediaKind.ts) at the point it is
 * needed (mpv's `video` property). Every Track source already carries the
 * Drive filename, and the whole Track object is persisted verbatim in
 * db.recentTracks/db.playCounts — so a derived value needs no optional field,
 * no Dexie change and no migration of persisted sessions.
 */
/** One split-copy part as needed to build the virtual stream URL. */
export type TrackTelegramManifestPart = {
  messageId: number;
  size: number;
};

/** Telegram split-copy manifest summary carried on a virtual movie item. */
export type TrackTelegramManifest = {
  peerId: string;
  messageId: number;
  status: "ok" | "incomplete" | "invalid";
  partCount: number;
  okCount: number;
  missingCount: number;
  corruptCount: number;
  errorCode?: string | undefined;
  /** Ordered part message ids and byte sizes; absent on older persisted rows. */
  parts?: TrackTelegramManifestPart[] | undefined;
};

/** One episode audio/server choice (sv1 Vietsub, sv2 Thuyết Minh). */
export type TrackHhpandaSource = {
  sv: 1 | 2;
  /** Opaque Rust-side episode/source ID. */
  id: string;
};

/** HHPanda episode metadata carried onto the synthetic Track (Slices 4/5). */
export type TrackHhpandaMeta = {
  slug: string;
  ep: string;
  label?: string | undefined;
  sources: TrackHhpandaSource[];
  /** True while the episode was added by an incremental update and not seen. */
  isNew?: boolean | undefined;
};

/** SieuTamPhim episode metadata carried onto the synthetic Track (Slice S3+). */
export type TrackStpMeta = {
  /** Opaque Rust-side show ID. */
  slug: string;
  ep: string;
  label?: string | undefined;
  servers: string[];
  hasHx: boolean;
  hasKp: boolean;
  /** True while the episode was added by an incremental update and not seen. */
  isNew?: boolean | undefined;
};

/** Video source 3 episode metadata carried onto the synthetic Track (Slice M3). */
export type TrackSource3Meta = {
  /** Opaque Rust-side show ID (`vs3_` + 24 hex). */
  showId: string;
  /** Opaque Rust-side episode choice ID (`ve3_` + 24 hex). */
  episodeId: string;
  epKey: string;
  serverKey: string;
  serverLabel: string;
  /** Optional localhost subtitle URL from open_stream (never a raw URL). */
  subtitle?: string | undefined;
};

/** Saved local sports recording metadata carried onto a replayable VOD track. */
export type TrackSportsRecordingMeta = {
  path: string;
  displayName: string;
  matchName: string;
  sourceName: string;
  incomplete: boolean;
};

/** Live sports match metadata carried onto the synthetic playback track. */
export type TrackSportsMeta = {
  matchId: string;
  sourceId: string;
  sourceName: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  status: string;
  clock?: string | undefined;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
  language?: "vi" | "en" | null | undefined;
};

export type Track = {
  id: string;
  title: string;
  artist: string;
  streamUrl: string;
  /** MIME type for synthetic/non-Drive media (absent on older rows). */
  mimeType?: string | undefined;
  size?: number | undefined;
  /**
   * The Drive row's `modifiedTime` (ISO-8601), carried ONLY so caches keyed on
   * the file's VERSION can invalidate — the embedded-chapter cache
   * (`utils/chapters/cache`) is the one consumer.
   *
   * WHY it belongs on `Track` even though nothing renders it: `size` alone
   * cannot tell a re-encode apart when the new encode happens to land on the
   * same byte count. The chapter cache would then hit on the PREVIOUS file's
   * row and serve chapter ranges that point at different content. The folder
   * scan already keys on (size, modifiedTime) because its Drive listing asks
   * for both; carrying the row's value along the player path is what makes the
   * two paths agree instead of one of them silently caching forever.
   *
   * ABSENT means "unknown", never an error. That covers three real sources:
   * a listing whose Drive `fields` mask does not ask for the value, a Track
   * built from something that is not a Drive row, and an older persisted
   * session. It stays OPTIONAL on purpose: `Track` is stored verbatim in
   * `db.recentTracks`/`db.playCounts` and restored, so an older row simply
   * lacks the key — no Dexie version bump and no migration are involved. The
   * cache collapses every unknown onto one "unknown" key rather than refusing
   * to cache at all.
   */
  modifiedTime?: string | undefined;
  /** Drive creation time (feeds the `added:` filter / metadata cache identity). */
  createdTime?: string | undefined;
  /** Drive md5 checksum when known (metadata cache identity). */
  md5Checksum?: string | undefined;
  originalName?: string;
  /**
   * Drive resourceKey for a link-shared file. Carried so stream/download
   * requests can send X-Goog-Drive-Resource-Keys; absent for normal files and
   * older persisted sessions (no migration needed).
   */
  resourceKey?: string | undefined;
  /**
   * Which library source the track belongs to. Absent means "google" so
   * persisted tracks created before multi-source keep the Drive behavior.
   */
  source?: RootSource | undefined;
  /** Telegram audio duration in seconds, when the channel index knows it. */
  durationSecs?: number | undefined;
  /** Public Telegram channel username for t.me links; absent for private. */
  telegramUsername?: string | undefined;
  /** Telegram forum topic id; absent for non-forum channels. */
  topicId?: number | null | undefined;
  /** Present on virtual Telegram split-copy manifest items (phase 3). */
  telegramManifest?: TrackTelegramManifest | undefined;
  /** Present on virtual HHPanda episode items (Slice 3+). */
  hhpanda?: TrackHhpandaMeta | undefined;
  /** Present on virtual SieuTamPhim episode items (Slice S3+). */
  stp?: TrackStpMeta | undefined;
  /** Present on virtual Video source 3 episode items (Slice M3). */
  source3?: TrackSource3Meta | undefined;
  /** Present on live sports stream tracks (Sports-C2). */
  sports?: TrackSportsMeta | undefined;
  /** Present on saved sports recording replay tracks (Sports-C R3). */
  sportsRecording?: TrackSportsRecordingMeta | undefined;
  /** Legacy record could not be mapped to a Rust registry ID. */
  sourceUnavailable?: boolean | undefined;
  restoreTime?: number;
  restoreDuration?: number;
  parentId?: string;
  parentName?: string;
  /**
   * Real show title for sources whose direct parent folder is a server
   * (Rophim), where parentName cannot stand in for the show name. Absent on
   * older persisted rows (Recent falls back to the source3Shows cache).
   */
  showTitle?: string | undefined;
  queueItemId?: string;
  // Stamped ONLY by collectFolderTracks: the root folder the user picked for
  // "add folder to queue". Every recursively collected member shares this id
  // so the queue can collapse a whole added tree into one folder entry, while
  // parentId/parentName keep pointing at the direct containing folder.
  folderGroupId?: string;
  folderGroupName?: string;
};

/** The signed-in Google account's display profile. */
export type UserProfile = {
  name: string;
  email: string;
  picture: string;
};

export type PlayMode = "normal" | "shuffle" | "repeat-all" | "repeat-one";

/**
 * A row in the Drive explorer listing: a folder or a file, with optional
 * audio metadata attached for files (trackInfo is undefined for folders).
 */
// moved from App.tsx
export type DriveItem = {
  id: string;
  title: string;
  isFolder: boolean;
  /** MIME type for synthetic listing rows (Drive rows leave it undefined). */
  mimeType?: string | undefined;
  trackInfo?: Track | undefined;
  size?: number | undefined;
  createdTime?: string | undefined;
  modifiedTime?: string | undefined;
  md5Checksum?: string | undefined;
  // Real Drive parent id, kept top-level (not in trackInfo) so folder hits
  // from global search can carry it while trackInfo stays undefined for
  // folders. Absent for rows whose parent is unknown.
  parentId?: string | undefined;
  // Multi-source root metadata (virtual root rows). Absent on normal Drive
  // folder listings.
  sourceKind?: RootSource | undefined;
  // Virtual-root row whose service is signed out: dimmed, not openable.
  needsLogin?: boolean | undefined;
  capabilities?: RootCapabilities | undefined;
  resourceKey?: string | undefined;
  /** Count of unseen new HHPanda episodes on a show folder row (badge only). */
  hhpandaNewCount?: number | undefined;
  /** Count of unseen new SieuTamPhim episodes on a show folder row (badge only). */
  stpNewCount?: number | undefined;
  /** Local cover URL for show folders (drplay protocol `/v1-cover`, `/v2-cover` or `/v3-cover`). */
  coverUrl?: string | undefined;
  /** Sports root flat match row (display-only; rendered by SportsMatchCard). */
  sportsMatch?: SportsFixtureRow | undefined;
};

// moved from App.tsx
export type BreadcrumbItem = {
  id: string;
  name: string;
};

// Canonical definition lives in utils/driveConstants.ts (TABS const + TabKey
// derive from the same literal values). Re-exported here so type-only
// consumers can keep importing from './types'.
export type { TabKey } from "./utils/driveConstants";
