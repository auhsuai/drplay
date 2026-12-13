/**
 * measure-sync.mjs — Slice 0 measurement for the "sync settings + history via
 * R2 + Worker" feature.
 *
 * WHAT THIS IS
 *   A pure Node ESM script with NO imports from `src/` (that tree is TypeScript
 *   and cannot be imported by plain `node`). Every cap and every row shape below
 *   is COPIED from the real source file named next to it. If a shape changes in
 *   `src/`, update the copy here too — this script is a measurement tool, not a
 *   production consumer.
 *
 * WHY IT EXISTS
 *   Slice 1 has to decide whether the history payload fits in ONE remote document
 *   or must be split. That decision needs a number, not a guess.
 *
 * HONESTY CONTRACT
 *   - The generated data is synthetic but DETERMINISTIC (seeded PRNG, never a
 *     bare Math.random), so two runs print byte-identical numbers.
 *   - It is generated AT the caps, which makes every figure an UPPER-BOUND
 *     ESTIMATE for a heavy user, not a measurement of any real account.
 *   - Byte counts are real: Buffer.byteLength(JSON.stringify(x), "utf8").
 *
 * Run: node scripts/measure-sync.mjs
 */

// ─────────────────────────────────────────────────────────────────────────────
// Caps — copied from src/utils/history.ts:10-12
// (RECENT_CAP, PLAY_COUNT_CAP, FOLDER_VISIT_CAP — all 1000, per user)
// ─────────────────────────────────────────────────────────────────────────────
const RECENT_CAP = 1000; // src/utils/history.ts:10
const PLAY_COUNT_CAP = 1000; // src/utils/history.ts:11
const FOLDER_VISIT_CAP = 1000; // src/utils/history.ts:12

// Favorites and playlists have NO cap in the code today (verified by grepping
// `CAP|LIMIT` across src/utils — only history.ts and driveRangeTokenizer own
// caps). These two counts are DELIBERATE ASSUMPTIONS for a heavy library:
const FAVORITES_ASSUMED = 300; // ASSUMPTION — no code cap exists
const PLAYLISTS_ASSUMED = 50; // ASSUMPTION — no code cap exists
const TRACKS_PER_PLAYLIST_ASSUMED = 200; // ASSUMPTION — no code cap exists

// Share of playlists carrying a cover image, and the size of that image.
// `PlaylistRow.coverImage` is a data URL (src/db/db.ts:54). The 40 KB figure
// mirrors a small JPEG re-encoded for a playlist tile; it is an ASSUMPTION.
const COVER_SHARE_ASSUMED = 0.3;
const COVER_DATA_URL_BYTES_ASSUMED = 40 * 1024;

// Settings document assumption: "about 25 user settings", each stored as
// {value, updatedAt} so a later merge can do last-writer-wins per key.
const SETTINGS_ASSUMED = 25;

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic PRNG (mulberry32) — same seed ⇒ same bytes, every run.
// ─────────────────────────────────────────────────────────────────────────────
const SEED = 0x51c0ffee;

function makeRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = makeRng(SEED);
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (list) => list[randInt(0, list.length - 1)];

// ─────────────────────────────────────────────────────────────────────────────
// Byte helpers
// ─────────────────────────────────────────────────────────────────────────────
const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const kb = (bytes) => bytes / 1024;
const mb = (bytes) => bytes / (1024 * 1024);

function fmtBytes(bytes) {
  return `${String(bytes).padStart(9)} B`;
}
function fmtKb(bytes) {
  return `${kb(bytes).toFixed(1).padStart(9)} KB`;
}
function fmtMb(bytes) {
  return `${mb(bytes).toFixed(2).padStart(8)} MB`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Synthetic Drive ids: 33 characters from the Drive id alphabet.
// ─────────────────────────────────────────────────────────────────────────────
const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

function driveId() {
  let out = "";
  for (let i = 0; i < 33; i += 1) out += ID_ALPHABET[randInt(0, 61)];
  return out;
}

// Monotonic id generator so every row in a table has a distinct id (a real
// account can, and does, repeat a Track across recentTracks/playCounts — using
// distinct ids here is the conservative, upper-bound choice).
let idCounter = 0;
function nextDriveId() {
  const base = driveId();
  idCounter += 1;
  // Keep the length at 33 while still guaranteeing uniqueness across the run.
  const suffix = String(idCounter).padStart(6, "0");
  return `${base.slice(0, 33 - suffix.length)}${suffix}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Title/artist pools: English + Vietnamese WITH diacritics, so the byte count
// reflects real multi-byte UTF-8 (not ASCII-only optimism).
// ─────────────────────────────────────────────────────────────────────────────
const TITLE_HEADS = [
  "Midnight",
  "Golden Hour",
  "Paper Planes",
  "Slow Motion",
  "Neon River",
  "Bình minh",
  "Chiều Hà Nội",
  "Mưa Sài Gòn",
  "Nắng tháng ba",
  "Đường về nhà",
  "Hồi ức",
  "Tình ca mùa hạ",
  "The Last Train",
  "Sea of Glass",
  "Quiet Fire",
];
const TITLE_TAILS = [
  "Live at the Blue Room",
  "Acoustic Version",
  "Remastered",
  "Bản thu âm tại gia",
  "Demo 2026",
  "Radio Edit",
  "Hòa âm mới",
  "Chương 1",
];
const ARTISTS = [
  "Nguyễn Văn Hùng",
  "Trần Thu Hà",
  "The Quiet Ensemble",
  "Lê Minh Tâm",
  "Blue Harbor",
  "Phạm Quỳnh Anh",
  "Night Owls",
  "Đỗ Bảo",
  "Hà Anh Tuấn",
  "Paper Kites",
];
const FOLDER_NAMES = [
  "Nhạc Việt",
  "Indie 2026",
  "Podcast — Phần 1",
  "Tuyển tập buổi sáng",
  "Live Sessions",
  "Nhạc không lời",
  "The Archive",
  "Đang nghe",
];

// ─────────────────────────────────────────────────────────────────────────────
// Track — shape copied from src/types.ts:13-54.
//
// Two facts from that file matter here:
//   1. `Track` carries NO image / NO base64 payload (cover art lives in the
//      metadata cache and in PlaylistRow.coverImage, not on Track).
//   2. `streamUrl` is the app's own proxy path "/drive-stream/<id>"
//      (src/types.ts:17) — a path, never a Drive token.
//
// ASSUMED PERSISTED SUBSET: the fields below are the ones a listing/queue row
// realistically carries when it lands in IndexedDB. `restoreTime`,
// `restoreDuration`, `queueItemId`, `folderGroupId`, `folderGroupName` are
// deliberately omitted (transient player/queue state, not session state).
// ─────────────────────────────────────────────────────────────────────────────
function makeTrack() {
  const id = nextDriveId();
  const title = `${pick(TITLE_HEADS)} — ${pick(TITLE_TAILS)}`;
  const artist = pick(ARTISTS);
  const folderId = nextDriveId();
  return {
    id,
    title,
    artist,
    streamUrl: `/drive-stream/${id}`,
    size: randInt(1_500_000, 32_000_000),
    modifiedTime: isoTime(randInt(1_600_000_000, 1_780_000_000)),
    originalName: `${title.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 40)}.mp3`,
    parentId: folderId,
    parentName: pick(FOLDER_NAMES),
  };
}

function isoTime(epochSec) {
  return new Date(epochSec * 1000).toISOString();
}

const USER_EMAIL = "listener@example.com"; // synthetic, not a real account
const nowMs = 1_780_000_000_000;
let clock = nowMs;

function nextTimestamp() {
  clock -= randInt(60_000, 900_000); // strictly decreasing, newest first
  return clock;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows — shape copied from src/db/db.ts
// ─────────────────────────────────────────────────────────────────────────────

// RecentTrackRow — src/db/db.ts:59-75
// (+ `watchUpdatedAt`, which slice 3 is planned to add to the row.)
function makeRecentTrackRow() {
  const createdAt = nextTimestamp();
  const duration = randInt(120, 420);
  return {
    id: "", // filled by caller with track.id
    track: null, // filled by caller
    userEmail: USER_EMAIL,
    createdAt,
    watchPosition: randInt(0, duration),
    watchDuration: duration,
    // SLICE 3 FIELD (not in db.ts yet): epoch ms of the last watch-position
    // flush, so two devices can last-writer-wins the resume point.
    watchUpdatedAt: createdAt + randInt(1_000, 600_000),
  };
}

// PlayCountRow — src/db/db.ts:134-139
function makePlayCountRow(track) {
  return { id: track.id, track, count: randInt(1, 240), userEmail: USER_EMAIL };
}

// FolderVisitRow — src/db/db.ts:140-146
function makeFolderVisitRow() {
  return {
    id: nextDriveId(),
    name: pick(FOLDER_NAMES),
    count: randInt(1, 500),
    lastVisited: nextTimestamp(),
    userEmail: USER_EMAIL,
  };
}

// favorites table row — src/db/db.ts:264-267 / 282-285
// Table type is `Track & { userEmail: string; createdAt?: number }`.
function makeFavoriteRow(track, createdAt) {
  return { ...track, userEmail: USER_EMAIL, createdAt };
}

// Deterministic base64 payload standing in for a real JPEG data URL. Built from
// PRNG bytes so the output is byte-identical between runs.
function makeCoverDataUrl() {
  const raw = Buffer.alloc(Math.floor((COVER_DATA_URL_BYTES_ASSUMED * 3) / 4));
  for (let i = 0; i < raw.length; i += 1) raw[i] = randInt(0, 255);
  return `data:image/jpeg;base64,${raw.toString("base64")}`;
}

// PlaylistRow — src/db/db.ts:49-58
function makePlaylistRow(withCover) {
  const createdAt = nextTimestamp();
  const tracks = [];
  for (let i = 0; i < TRACKS_PER_PLAYLIST_ASSUMED; i += 1) {
    tracks.push(makeTrack());
  }
  const row = {
    id: nextDriveId(),
    name: `Playlist ${pick(TITLE_HEADS)}`,
    createdAt,
    tracks,
    pinned: rng() < 0.2,
    userEmail: USER_EMAIL,
  };
  if (withCover) row.coverImage = makeCoverDataUrl();
  return row;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dataset builders
// ─────────────────────────────────────────────────────────────────────────────
function buildRecentTracks() {
  const rows = [];
  for (let i = 0; i < RECENT_CAP; i += 1) {
    const track = makeTrack();
    const row = makeRecentTrackRow();
    row.id = track.id;
    row.track = track;
    rows.push(row);
  }
  return rows;
}

function buildPlayCounts() {
  const rows = [];
  for (let i = 0; i < PLAY_COUNT_CAP; i += 1)
    rows.push(makePlayCountRow(makeTrack()));
  return rows;
}

function buildFolderVisits() {
  const rows = [];
  for (let i = 0; i < FOLDER_VISIT_CAP; i += 1) rows.push(makeFolderVisitRow());
  return rows;
}

function buildFavorites() {
  const rows = [];
  for (let i = 0; i < FAVORITES_ASSUMED; i += 1) {
    rows.push(makeFavoriteRow(makeTrack(), nextTimestamp()));
  }
  return rows;
}

function buildPlaylists() {
  const covered = Math.round(PLAYLISTS_ASSUMED * COVER_SHARE_ASSUMED);
  const rows = [];
  for (let i = 0; i < PLAYLISTS_ASSUMED; i += 1) {
    // Deterministic "first N are covered" split (no bare Math.random).
    rows.push(makePlaylistRow(i < covered));
  }
  return rows;
}

// The no-cover variant is derived from the SAME rows (only `coverImage` deleted),
// so the difference between the two variants is exactly the cover payload — not
// a different PRNG draw of ids/pinned flags.
function stripCovers(playlists) {
  return playlists.map((row) => {
    const { coverImage, ...rest } = row;
    void coverImage;
    return rest;
  });
}

// Settings document — 25 user settings, each {value, updatedAt}.
// Values are typed realistically (booleans, enum-ish strings, numbers, lists)
// because the JSON byte cost differs a lot between `true` and a 30-char string.
function buildSettingsDoc() {
  const keys = [
    "theme",
    "language",
    "watchBar.audio",
    "watchBar.video",
    "watchBar.recentFiles",
    "watchBar.recentlyAdded",
    "watchBar.myDrive",
    "watchBar.liked",
    "resumeFromLastPosition",
    "metadataFetchEnabled",
    "minimizeToTray",
    "sidebarOpen",
    "sortOption",
    "skipActions.intro",
    "skipActions.outro",
    "skipActions.recap",
    "skipActions.sponsor",
    "skipActions.preview",
    "skipActions.other",
    "shortcutOverrides",
    "uploadStreams",
    "uploadChunkMib",
    "chapterScopeFolderId",
    "playbackBufferSeconds",
    "volumeNormalization",
  ];
  const values = [
    "dark" /* theme */,
    "vi" /* language */,
    true,
    false,
    true,
    true,
    true,
    false,
    true,
    true,
    true,
    true,
    "name-asc" /* sortOption */,
    "auto",
    "auto",
    "ask",
    "off",
    "auto",
    "auto",
    {
      "player.toggle": [{ key: " ", mods: [] }],
      "player.next": [{ key: "ArrowRight", mods: ["Ctrl"] }],
    } /* shortcutOverrides */,
    4 /* uploadStreams */,
    8 /* uploadChunkMib */,
    "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456" /* chapterScopeFolderId */,
    400 /* playbackBufferSeconds */,
    false,
  ];
  const doc = { v: 1, updatedAt: nowMs };
  const settings = {};
  for (let i = 0; i < SETTINGS_ASSUMED; i += 1) {
    const key = keys[i % keys.length];
    settings[key] = {
      value: values[i % values.length],
      updatedAt: nowMs - i * 90_000,
    };
  }
  doc.settings = settings;
  return doc;
}

// ─────────────────────────────────────────────────────────────────────────────
// Report rendering
// ─────────────────────────────────────────────────────────────────────────────
const RULE = "=".repeat(78);
const THIN = "-".repeat(78);

function section(title) {
  console.log(`\n${RULE}\n${title}\n${RULE}`);
}

function row(label, bytes, count) {
  const per = count > 0 ? `${(bytes / count).toFixed(0)} B/row` : "—";
  console.log(
    `  ${label.padEnd(34)} ${fmtBytes(bytes)}  ${fmtKb(bytes)}  ${fmtMb(bytes)}  ${per}`,
  );
}

function header() {
  console.log(
    `  ${"item".padEnd(34)} ${"bytes".padStart(10)}  ${"KB".padStart(12)}  ${"MB".padStart(11)}  per-row`,
  );
  console.log(`  ${THIN}`);
}

function main() {
  console.log(RULE);
  console.log("drplay sync payload measurement — Slice 0");
  console.log(RULE);
  console.log("Mode          : synthetic, DETERMINISTIC (seeded mulberry32)");
  console.log(`Seed          : 0x${SEED.toString(16)}`);
  console.log(
    "Caps          : recentTracks=1000, playCounts=1000, folderVisits=1000",
  );
  console.log("                (src/utils/history.ts:10-12)");
  console.log(
    `Assumptions   : favorites=${FAVORITES_ASSUMED}, playlists=${PLAYLISTS_ASSUMED} x ${TRACKS_PER_PLAYLIST_ASSUMED} tracks,`,
  );
  console.log(
    `                ${Math.round(COVER_SHARE_ASSUMED * 100)}% of playlists carry a ~${COVER_DATA_URL_BYTES_ASSUMED / 1024} KB coverImage data URL,`,
  );
  console.log(
    `                settings=${SETTINGS_ASSUMED} entries of {value, updatedAt}`,
  );
  console.log('Byte count    : Buffer.byteLength(JSON.stringify(doc), "utf8")');
  console.log("");
  console.log(
    "!! WARNING: every figure below is an UPPER-BOUND ESTIMATE at the caps.",
  );
  console.log(
    "!! It is NOT a measurement of any real account. A light user is far",
  );
  console.log(
    "!! smaller; a real account's playCounts/recentTracks usually OVERLAP the",
  );
  console.log(
    "!! same tracks, while this script generates distinct ids (conservative).",
  );

  // Build in a fixed order so the PRNG stream (and therefore every byte) is
  // reproducible run to run.
  const recentTracks = buildRecentTracks();
  const playCounts = buildPlayCounts();
  const folderVisits = buildFolderVisits();
  const favorites = buildFavorites();
  const playlistsWithCover = buildPlaylists();
  const playlistsNoCover = stripCovers(playlistsWithCover);
  const settingsDoc = buildSettingsDoc();

  const recentBytes = bytesOf(recentTracks);
  const playCountBytes = bytesOf(playCounts);
  const folderVisitBytes = bytesOf(folderVisits);
  const favoriteBytes = bytesOf(favorites);
  const playlistsWithCoverBytes = bytesOf(playlistsWithCover);
  const playlistsNoCoverBytes = bytesOf(playlistsNoCover);

  // ── 1. Per-table sizes ────────────────────────────────────────────────────
  section("1) Per-table size (each table serialised on its own)");
  header();
  row("recentTracks", recentBytes, recentTracks.length);
  row("playCounts", playCountBytes, playCounts.length);
  row("folderVisits", folderVisitBytes, folderVisits.length);
  row("favorites", favoriteBytes, favorites.length);
  row(
    "playlists (30% coverImage)",
    playlistsWithCoverBytes,
    playlistsWithCover.length,
  );
  row(
    "playlists (no coverImage)",
    playlistsNoCoverBytes,
    playlistsNoCover.length,
  );
  console.log(`  ${THIN}`);
  const allTablesNoCover =
    recentBytes +
    playCountBytes +
    folderVisitBytes +
    favoriteBytes +
    playlistsNoCoverBytes;
  const allTablesWithCover =
    recentBytes +
    playCountBytes +
    folderVisitBytes +
    favoriteBytes +
    playlistsWithCoverBytes;
  row("SUM (all tables, no cover)", allTablesNoCover, 0);
  row("SUM (all tables, 30% cover)", allTablesWithCover, 0);

  // ── 2. settings doc ───────────────────────────────────────────────────────
  section("2) settings-v1.json (single document, 25 settings)");
  header();
  const settingsBytes = bytesOf(settingsDoc);
  row("settings-v1.json", settingsBytes, SETTINGS_ASSUMED);

  // ── 3. history as ONE document ────────────────────────────────────────────
  section("3) history-v1.json — ALL history tables in ONE document");
  header();
  const historyOneDocWithCover = {
    v: 1,
    updatedAt: nowMs,
    recentTracks,
    playCounts,
    folderVisits,
    favorites,
    playlists: playlistsWithCover,
  };
  const historyOneDocNoCover = {
    ...historyOneDocWithCover,
    playlists: playlistsNoCover,
  };
  const oneDocWithCoverBytes = bytesOf(historyOneDocWithCover);
  const oneDocNoCoverBytes = bytesOf(historyOneDocNoCover);
  row("history-v1 (30% coverImage)", oneDocWithCoverBytes, 0);
  row("history-v1 (no coverImage)", oneDocNoCoverBytes, 0);

  // ── 4. history split into TWO documents ───────────────────────────────────
  section("4) history split into 2 documents");
  header();
  // Doc A — the play/visit history (grows with listening behaviour).
  const docAWithCover = {
    v: 1,
    updatedAt: nowMs,
    recentTracks,
    playCounts,
    folderVisits,
  };
  // Doc B — user-curated lists (grows with curation, and holds the heavy covers).
  const docBWithCover = {
    v: 1,
    updatedAt: nowMs,
    favorites,
    playlists: playlistsWithCover,
  };
  const docBNoCover = {
    v: 1,
    updatedAt: nowMs,
    favorites,
    playlists: playlistsNoCover,
  };
  const docABytes = bytesOf(docAWithCover);
  const docBWithCoverBytes = bytesOf(docBWithCover);
  const docBNoCoverBytes = bytesOf(docBNoCover);
  row("A: recent+playCounts+folders", docABytes, 0);
  row("B: favorites+playlists (cover)", docBWithCoverBytes, 0);
  row("B: favorites+playlists (no cvr)", docBNoCoverBytes, 0);
  console.log(`  ${THIN}`);
  row("A + B (30% coverImage)", docABytes + docBWithCoverBytes, 0);
  row("A + B (no coverImage)", docABytes + docBNoCoverBytes, 0);

  // ── 5. The weight of coverImage ───────────────────────────────────────────
  section("5) How heavy is PlaylistRow.coverImage?");
  header();
  const coverBytes = playlistsWithCoverBytes - playlistsNoCoverBytes;
  row(
    "playlists WITH coverImage",
    playlistsWithCoverBytes,
    playlistsWithCover.length,
  );
  row(
    "playlists WITHOUT coverImage",
    playlistsNoCoverBytes,
    playlistsNoCover.length,
  );
  row(
    "coverImage overhead (delta)",
    coverBytes,
    Math.round(PLAYLISTS_ASSUMED * COVER_SHARE_ASSUMED),
  );
  const coveredCount = Math.round(PLAYLISTS_ASSUMED * COVER_SHARE_ASSUMED);
  console.log(
    `  ${THIN}\n  covered playlists: ${coveredCount}/${PLAYLISTS_ASSUMED}` +
      `  → about ${(coverBytes / coveredCount / 1024).toFixed(1)} KB per covered playlist`,
  );

  // ── 6. Summary ────────────────────────────────────────────────────────────
  section("6) SUMMARY — 1 doc vs 2 docs");
  const MB = 1024 * 1024;
  const decisions = [
    ["history-v1.json as 1 doc (30% cover)", oneDocWithCoverBytes],
    ["history-v1.json as 1 doc (no cover)", oneDocNoCoverBytes],
    ["history as 2 docs, A + B (30% cover)", docABytes + docBWithCoverBytes],
    ["history as 2 docs, A + B (no cover)", docABytes + docBNoCoverBytes],
  ];
  header();
  for (const [label, bytes] of decisions) {
    const verdict = bytes > MB ? "> 1 MB  ✗" : "≤ 1 MB  ✓";
    console.log(`  ${label.padEnd(40)} ${fmtMb(bytes)}  ${verdict}`);
  }
  console.log(`  ${THIN}`);
  console.log(`  Threshold used here: 1 MB = ${MB} bytes`);
  console.log(
    `  settings-v1.json alone: ${fmtKb(settingsBytes)} (${settingsBytes} B)`,
  );
  const biggestHalf = docABytes >= docBWithCoverBytes ? "A" : "B";
  console.log(
    `  largest doc AFTER the split: ${biggestHalf} (` +
      `${fmtMb(Math.max(docABytes, docBWithCoverBytes))}) — still over 1 MB`,
  );

  // ── 7. Sensitivity: what if Track were minimal? ───────────────────────────
  section("7) Sensitivity — Track field set (why the numbers move)");
  const minimalRecent = recentTracks.map((r) => ({
    ...r,
    track: {
      id: r.track.id,
      title: r.track.title,
      artist: r.track.artist,
      streamUrl: r.track.streamUrl,
      size: r.track.size,
      modifiedTime: r.track.modifiedTime,
    },
  }));
  const minimalBytes = bytesOf(minimalRecent);
  header();
  row("recentTracks (9-field Track)", recentBytes, recentTracks.length);
  row("recentTracks (6-field Track)", minimalBytes, minimalRecent.length);
  row(
    "delta (originalName+parentId+name)",
    recentBytes - minimalBytes,
    recentTracks.length,
  );
  console.log(
    `  ${THIN}\n  → persisting fewer Track fields shrinks recentTracks by ` +
      `${(((recentBytes - minimalBytes) / recentBytes) * 100).toFixed(1)}%`,
  );

  // ── 8. Sensitivity: playlists carrying Track REFERENCES instead of Tracks ──
  // Not a proposal to change code here — just the number the 1-doc/2-doc
  // decision needs, because embedded full Track objects are the dominant term.
  section(
    "8) Sensitivity — playlists carrying track IDs instead of full Tracks",
  );
  const refOnlyPlaylists = playlistsWithCover.map((row) => ({
    ...row,
    tracks: row.tracks.map((t) => t.id),
  }));
  const refOnlyNoCover = stripCovers(refOnlyPlaylists);
  const refOnlyBytes = bytesOf(refOnlyPlaylists);
  const refOnlyNoCoverBytes = bytesOf(refOnlyNoCover);
  const docBRefNoCover = bytesOf({
    v: 1,
    updatedAt: nowMs,
    favorites,
    playlists: refOnlyNoCover,
  });
  header();
  row(
    "playlists: full Tracks (30% cover)",
    playlistsWithCoverBytes,
    playlistsWithCover.length,
  );
  row(
    "playlists: full Tracks (no cover)",
    playlistsNoCoverBytes,
    playlistsNoCover.length,
  );
  row("playlists: id refs (30% cover)", refOnlyBytes, refOnlyPlaylists.length);
  row(
    "playlists: id refs (no cover)",
    refOnlyNoCoverBytes,
    refOnlyNoCover.length,
  );
  row("B with id refs (no cover)", docBRefNoCover, 0);
  console.log(`  ${THIN}`);
  console.log(
    `  → id refs shrink playlists by ${(
      (1 - refOnlyNoCoverBytes / playlistsNoCoverBytes) *
      100
    ).toFixed(1)}% (no-cover comparison)`,
  );

  section("END OF MEASUREMENT");
  console.log(
    "Re-run the script to confirm determinism: `node scripts/measure-sync.mjs`",
  );
}

main();
