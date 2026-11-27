# Plan — chapter metadata as a first-class skip source

Status: design, awaiting the user's answers in §7. Written 2026-11-27.

## 1. What the user asked for

1. Read chapters from the file and show them automatically on the seek rail,
   like VLC (`04:23 - Parte A` under the cursor).
2. Only opening / ending / eye-catch / next-episode-preview get a coloured
   band. `Parte A` / `Parte B` are main content and must NOT be painted.
3. Metadata is authored by the encoder, so it **outranks** a hand-drawn user
   segment. Where they overlap the user segment is disabled at view time and
   the user is told.
4. Per-file / per-folder settings for which chapter kinds are shown and how the
   player reacts to each: one dropdown per kind with `off` / `ask me` /
   `auto skip`, replacing the current on/off switches.
5. Folders: a folder holds many files, each with its own chapters. Needs a real
   technique, not a guess.
6. Reuse the shipped UI. No invented components; ask before adding any.

## 2. Verified facts (probed on the real file, 2026-11-27)

```
D:\[A&C] One Piece - [0001-0130] [R2J DVDrip] [Multi-Audio-Subs] [VFR] [v2]\
   [A&C] One Piece - 0125 [DVDrip] [Multi-Audio-Subs] [v2] [3D77B06F].mkv
```

```
Intro                                        0.000     - 26.151
Opening 03 - "Hikari E" por The Babystars   26.151     - 110.544
Parte A                                    110.544     - 710.543
Parte B                                    710.543     - 1314.547
Ending 08 - "Shining ray" por Janne Da Arc 1314.547    - 1385.551
Adelanto                                   1385.551    - 1418.016
duration 1418.048
```

What this proves:
- Titles are **not** English. This file is Spanish (`Adelanto`, `Parte`,
  `por`). Kind detection must be multilingual or it classifies nothing.
- Titles carry noise (`Opening 03 - "Hikari E" por The Babystars`, 51 chars).
  A rail label needs cleaning or it collides at rail scale.
- Chapters carry a **start only**; `end` is the next chapter's start, or the
  track duration for the last one. mpv's `chapter-list` exposes `time` + `title`.

## 3. R&D — how chapters can actually be read

The decisive discovery: **DrPlay is cloud-first.** Playback goes through a
localhost Range proxy in front of Google Drive
(`src-tauri/src/stream_proxy/mod.rs`), and mpv is handed a URL
(`src-tauri/src/mpv/mod.rs:259`). There is no local-file playback path for the
library. That removes the "just open the file" options and makes the choice
non-obvious, so all four routes were evaluated.

### A. mpv `chapter-list` — the app already has this
`src/lib/mpvControl/tracks.ts:105` reads `chapter-list` from the running mpv.
Free, zero dependencies, already used by the menu. **Perfect for the file that
is currently loaded; useless for a folder**, because the property only describes
whatever mpv has open. Scanning a folder this way would mean loading every file
into the player — kills playback, seconds per file, hopeless at 130 episodes.

### B. `lofty` — already a dependency, **but unsuitable**
`src-tauri/Cargo.toml:51`. lofty is an *audio* metadata library; its supported
formats are MP3, FLAC, MP4, Ogg, WAV, AIFF, APE, WavPack. **No Matroska.** On
the user's `.mkv` files it would silently return zero chapters, which reads as
"this file has no chapters" — the worst possible failure mode.

### C. A Matroska parser crate (`matroska`, `mkv-element`, `filmcraft-matroska`)
Would work on MKV, but adds a parser surface for one field and still does
nothing for MP4/AVI/TS. Only worth it if D proves impossible.

### D. Read over HTTP Range from the proxy — **the right shape**
The app already has an authenticated, Range-capable HTTP path to every file
(`stream_proxy`; it forwards `Range` and returns `206`). Matroska keeps
`Chapters` in a top-level element that is normally near the file start
(`SeekHead` → `Chapters`), and MP4 keeps `chpl`/`udta` in `moov` — both are
reachable with a handful of small range requests. This is also the ONLY route
that works for files the user has not downloaded, which is the library's normal
state.

**Recommended: A for the loaded file, D for folder scans, with a cache.**
C stays as the fallback if D turns out impractical for a container we care
about.

## 4. Precedence change (the part I had wrong)

Current: `resolveLayeredSegments` (`src/utils/skipSegments/logic.ts:262`) layers
`file > direct parent > … > root`, all user-authored.

New ordering:

```
metadata chapter (from the file's own container)
  > user segment (file)
    > user segment (nearest folder)
      > … > root
```

A user segment overlapping a metadata chapter is **not deleted**. It is dropped
from the *active* set at view time and reported, so the UI can say
"overridden by chapter metadata". Mutating user rows during a read would be a
destructive side effect and would fight the Drive config merge.

## 5. What this costs — the UI the user must approve

Requirements 3–5 cannot be met by the shipped settings UI unchanged:

- The **mode row** is one dropdown for the whole feature
  (`SkipSegmentsSection.tsx:227`). Requirement 4 wants one dropdown **per
  chapter kind** — up to 5 new rows, each three-state.
- The six **category switches** (`2×3` grid) are on/off. Requirement 4 replaces
  them with a three-state control.
- Folder scope needs a scan trigger + progress, which is a surface that does not
  exist yet.

Reusable as-is: `OptionDropdown` (already used for the mode row and the
editor's category picker — a 3-option dropdown is exactly its shape),
`SkipSegmentsDialog`'s shell (`FolderDialogHeader`, `Skeleton`, row layout,
`ConfirmDialog`), `SKIP_CATEGORY_STYLE` + `buildMarkerBands` for painting, and
the `ShortcutsSection` row tokens for any new row.

**No new component is required, but the settings panel gains rows.** That is a
visible design change, and the user asked to be told before it happens.

## 6. Performance note for folder scans

A folder of 130 episodes at one small range request each is fine only if it is
(a) bounded to a few concurrent reads, (b) cached, and (c) never on the playback
path. Cache key: `(userEmail, trackId, fileSize, fileModifiedTime)` in Dexie;
a changed `fileSize`/`modifiedTime` invalidates. Scans run on demand, never at
app start, and never for a folder the user has not opened.

## 7. Open questions — these block coding

1. **Which kinds get a band and a dropdown?** Proposed: `intro` (title card),
   `opening` (the song — a *different* chapter in this very file), `ending`,
   `preview` (next episode / `Adelanto` / `avance` / `prévia`), `eyecatch`,
   `recap`. Six kinds is a lot of dropdowns; four is tidier. Which set?
2. **Folder scope needs reading remote files.** Confirm route D (HTTP Range
   against the existing proxy, cached) is acceptable — it is the only route that
   works for files kept on Drive and not downloaded. If you would rather avoid
   it, folder scanning must be dropped, and requirement 5 with it.
3. **Where does the override notice appear?** A toast when playback enters the
   range, a badge on the row in the editor, or both. The user said "báo cho
   user" without naming a surface.
4. **Rail label**: raw chapter title (`Opening 03 - "Hikari E" por The
   Babystars`) or a cleaned/shortened form? Raw will collide.
5. **Three-state dropdowns**: replace the category switches entirely, or keep
   switches for the *user* categories and add dropdowns only for *metadata*
   kinds? The request reads as "replace", but that also changes the existing
   user-segment behaviour, so it needs a clear yes.

## 8. Sources
- Live `ffprobe -show_chapters` output on the user's file (§2).
- https://www.matroska.org/technical/chapters.html — ChapterTimeStart/End,
  EditionFlagDefault, nested chapters.
- https://docs.rs/matroska/latest/matroska/struct.ChapterEdition.html —
  evaluated crate shape (not chosen).
- lofty 0.24.0 supported-format table
  (https://docs.rs/crate/lofty/0.24.0/source/README.md) — evidence of **no**
  Matroska support.
- Repo evidence: `src-tauri/src/stream_proxy/mod.rs` (Range forwarding, 206),
  `src/lib/mpvControl/tracks.ts:105` (`chapter-list`), `src-tauri/Cargo.toml:51`
  (`lofty`), `src-tauri/tauri.conf.json` (only `libmpv-2.dll` is bundled —
  no ffprobe shipped).
