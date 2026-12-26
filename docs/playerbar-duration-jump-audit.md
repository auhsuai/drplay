# DrPlay PlayerBar Duration Jump Audit — 2026-12-22

**Repo:** `D:\drplay` · **HEAD:** `da217f7d` (`fix(player): guard SMTC timeline by engine track and follow duration events`) · **Task type:** Review-Only audit (no code/test/config/runtime edits)

**Report:** `docs/playerbar-duration-jump-audit.md` (new file; created by this audit only). No source, test, config, or runtime file was modified.

**Tags used below:** `[VERIFIED]` = read directly from repo source/test/config, official fetched docs/source, or command output. `[INFERENCE]` = reasoned conclusion not live-reproduced. Every factual claim has a `file:line` citation or a fetched URL. No claim relies on memory alone.

---

## 0. Scope, method, tools, and limits

### 0.1 Scope
- Symptom under audit: while playing (and reportedly even before anything has played), the duration shown in the **PlayerBar** occasionally jumps by 1–2 s and returns to the previous duration.
- Audited surfaces: PlayerBar `SeekBar` total duration (primary), plus the mirrors that share the same duration/formatting contracts: NowPlaying `SeekBar` / `VideoPlayerBar` / `VideoTimeDisplay`, PiP duration, SMTC/media-controls timeline, Media Info dialog, queue rows, and metadata/persistence duration fallback (audit #9).
- Out of scope: changing behavior, fixing code, full test/build runs.

### 0.2 Graph-first queries (`codebase-memory-mcp`, project `D-drplay`)
Commands/tool calls actually run:
- `list_projects` → `D-drplay` root `D:/drplay`, branch `main`.
- `index_status(project="D-drplay")` → nodes 25,958 / edges 113,540; status `ready`; indexed_at `2026-12-22T08:01:51Z`; `parse_partial` 129 files (truncated list), `not_indexed` 78 files / 11 dirs, `watch.watched=false` (`watcher_disabled`). `[VERIFIED]`
- `search_graph` queries: `duration`, `duration-estimated`, `knownDuration`, `getDuration`, `onDuration durationchange dispatchPropertyEvent`, `SeekBar formatTime mediaInfo`.
  - `knownDuration` → `D-drplay.src.hooks.useMediaControls.knownDuration` (`src/hooks/useMediaControls.ts:49-53`).
  - `getDuration` → `AudioController.getDuration` (`src/lib/AudioController.ts:130-132`), `MpvAudioController.getDuration` (`src/lib/mpvAudio/controller.ts:61-63`), `VideoTimeDisplay.safeDuration` (`src/ui/NowPlaying/components/VideoTimeDisplay.tsx:26-28`), `formatDuration` (`src/ui/MainContent/utils/formatDuration.ts:1-10`), `hasEmbeddedDurationTag` (`src/utils/metadata/pipelineHelpers.ts:57-78`), `MediaControlsUpdate.duration` (`src-tauri/src/media_controls.rs:52`), etc.
  - `onDuration durationchange dispatchPropertyEvent` → `dispatchPropertyEvent` (`src/lib/mpvProtocol.ts:494-573`).
  - `SeekBar formatTime mediaInfo` → `formatTime` (`src/utils/formatTime.ts:1-13`), `SeekBar` (`src/ui/components/SeekBar.tsx:66-415`), `getMediaInfo` (`src/lib/mpvControl/mediaInfo.ts:25-78`), etc.
- `trace_path(function_name="D-drplay.src.lib.AudioController.AudioController.getDuration", direction="inbound")` → 10 callers including `SeekBar`, `VideoTimeDisplay`, `useMediaControls.readTimeline`, `usePlayer` (`useMediaControls.ts:49-53`, `VideoTimeDisplay.tsx:70`, etc.).
- `check_index_coverage` on 35 candidate paths → first page 20/35 returned `status=no_recorded_issue`, `freshness=metadata_match`; caveat: "Best-effort signal only. No recorded issue does not prove graph or source completeness." (remaining 15 not returned on that page). Because the index has 129 partially parsed files and 78 ignored files, every cited path/line was re-read from source with `read`/`rg`. `[VERIFIED]`

### 0.3 Official docs / external source method
- `parallel-search` MCP `web_search` succeeded for the mpv manual/input.rst query; a subsequent `web_search` call hit HTTP 429 free-tier rate limit. `parallel-search` `web_fetch` succeeded for:
  - `https://raw.githubusercontent.com/mpv-player/mpv/master/DOCS/man/input.rst`
  - `https://mpv.io/manual/stable/`
  - `https://raw.githubusercontent.com/mpv-player/mpv/master/player/command.c`
- Fallback after the rate limit (per protocol): direct HTTPS read-only fetch of official repos:
  - mpv `v0.41.0` and `master` source tarballs (searched full trees with `rg`), plus the exact shipped build commit `fffe7a23a` files `DOCS/man/input.rst`, `player/command.c`, `player/loadfile.c`, `player/playloop.c`, `demux/demux.c`, `demux/demux_lavf.c` from `raw.githubusercontent.com/mpv-player/mpv/fffe7a23a/...`.
  - FFmpeg `https://raw.githubusercontent.com/FFmpeg/FFmpeg/master/libavformat/avformat.h`.
- Local binary version: `src-tauri/bin/libmpv-2.dll` FileVersion/ProductVersion = `v0.41.0-1206-gfffe7a23a` (PowerShell `FileVersionInfo`). `[VERIFIED]`
- `context7` / `deepwiki` / `microsoft-learn`: not used — N/A for official mpv C/CLI docs; official mpv source/manual was used directly. `playwright`: N/A — no running `drplay`/`mpv` process was found (`Get-Process` empty), no app instance to attach, and no code changes were made. No tests/typecheck were run (optional for this read-only audit).

---

## 1. Official mpv documentation/source findings

### 1.1 `duration` property is explicitly an estimate; `duration/full` adds ms
`[VERIFIED]` Quoted from official manual (`https://mpv.io/manual/stable/`; also `https://mpv.io/manual/master/`; raw source `https://raw.githubusercontent.com/mpv-player/mpv/master/DOCS/man/input.rst`):

> `duration`
> Duration of the current file in seconds. If the duration is unknown, the
> property is unavailable. Note that the file duration is not always exactly
> known, so this is an estimate.
>
> This has a sub-property:
>
> `duration/full`
> `duration` with milliseconds.

Exact shipped-commit copy (`https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L2347-L2355`):
- lines 2347–2350: the `duration` estimate wording above.
- lines 2352–2355: `duration/full` with milliseconds.

mpv implementation at the shipped commit:
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/command.c#L722-L732`: `mp_property_duration` returns `get_time_length(mpctx)`; if `len < 0` it returns `M_PROPERTY_UNAVAILABLE`.
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/command.c#L700-L720` (`property_time`): `M_PROPERTY_KEY_ACTION` only accepts key `"full"`; `M_PROPERTY_GET` returns the double `time`. `mpv_observe_property` in DrPlay uses `MPV_FORMAT_NODE` (`src-tauri/src/player/engine/lifecycle.rs:166-176`), so DrPlay gets the double value of `duration`.
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/playloop.c#L521-L526` (tag v0.41.0 lines; same function) / shipped `fffe7a23a`: `get_time_length` returns `demuxer && demuxer->duration >= 0 ? demuxer->duration : MP_NOPTS_VALUE`. `[VERIFIED]`

### 1.2 `duration` can change/update at runtime and mpv notifies observed clients
`[VERIFIED]`
- Event-to-property map at shipped commit: `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/command.c#L4890-L4910`:
  - line 4892: `static const char *const *const mp_event_property_change[] = {`
  - line 4895: `E(MPV_EVENT_FILE_LOADED, "*"),`
  - line 4910: `E(MP_EVENT_DURATION_UPDATE, "duration"),`
- `update_demuxer_properties` notifies clients when the demuxer raises its duration event: `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/loadfile.c#L428-L429`:
  ```c
  if (events & DEMUX_EVENT_DURATION)
      mp_notify(mpctx, MP_EVENT_DURATION_UPDATE, NULL);
  ```
- Demuxer-side duration can be raised at runtime based on the highest demuxed timestamp (`https://github.com/mpv-player/mpv/blob/fffe7a23a/demux/demux.c#L2282-L2295`):
  ```c
  // Possibly update duration based on highest TS demuxed (but ignore subs).
  if (stream->type != STREAM_SUB) {
      if (dp->segmented)
          ts = MP_PTS_MIN(ts, dp->end);
      if (ts > in->highest_av_pts) {
          in->highest_av_pts = ts;
          double duration = in->highest_av_pts - in->d_thread->start_time;
          if (duration > in->d_thread->duration) {
              in->d_thread->duration = duration;
              // (Don't wakeup user thread, would be too noisy.)
              in->events |= DEMUX_EVENT_DURATION;
              in->duration = duration;
          }
      }
  }
  ```
  This dynamic update is **upward only** (`duration > in->d_thread->duration`). `[VERIFIED source]`
- Initial duration comes from the demuxer at open: `https://github.com/mpv-player/mpv/blob/fffe7a23a/demux/demux_lavf.c#L1683-L1701` computes the max audio/video `AVStream` duration, falling back to `AVFormatContext.duration / AV_TIME_BASE`, and assigns `demuxer->duration = duration`. `[VERIFIED]`
- The update hook runs both during load and every playloop iteration:
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/loadfile.c#L2000` calls `update_demuxer_properties(mpctx)` just before `mpv_notify(MPV_EVENT_FILE_LOADED)` at line 2040.
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/playloop.c#L1288` calls `update_demuxer_properties(mpctx)` in `run_playloop`.
  Thus a `duration` update can be published **before** `file-loaded` (during load) and **after** `file-loaded` (during playback/paused while demuxing continues). `[VERIFIED]`
- FFmpeg documents that duration itself may be estimated, including from bitrate (`https://raw.githubusercontent.com/FFmpeg/FFmpeg/master/libavformat/avformat.h`, fetched):
  ```c
  enum AVDurationEstimationMethod {
      AVFMT_DURATION_FROM_PTS,    ///< Duration accurately estimated from PTSes
      AVFMT_DURATION_FROM_STREAM, ///< Duration estimated from a stream with a known duration
      AVFMT_DURATION_FROM_BITRATE ///< Duration estimated from bitrate (less accurate)
  };
  ```
  This is FFmpeg's internal enum, not an mpv property. mpv's `demux_lavf.c` takes AVStream/AVFormatContext duration values that may originate from such estimation. `[VERIFIED]`
- **`duration-estimated` does not exist in mpv (refutes the research seed premise).** `[VERIFIED]`
  - `rg "duration-estimated|duration_estimated"` over the full mpv `v0.41.0` source tarball and full `master` tarball returned no matches.
  - The same `rg` over the six shipped-commit `fffe7a23a` files returned no matches; `DOCS/man/input.rst` at `fffe7a23a` documents only `duration` and `duration/full` (`#L2347-L2355`).
  - The same `rg` over DrPlay `src`, `src-tauri/src`, `docs`, `.agent` returned no matches (`RESULT=1`).
  - Official stable manual (`https://mpv.io/manual/stable/`) has no `duration-estimated` entry.
  Therefore DrPlay cannot subscribe to a `duration-estimated` property, and any fix relying on it would target a property mpv does not have. (The seed may have conflated FFmpeg's estimation enum or another player's API; unverified.)

### 1.3 `file-loaded` and `property-change` semantics
`[VERIFIED]`
- `file-loaded`: `https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L1928-L1929`:
  > `file-loaded` (`MPV_EVENT_FILE_LOADED`)
  > Happens after a file was loaded and begins playback.
- `property-change`: `https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L2007-L2008`:
  > `property-change` (`MPV_EVENT_PROPERTY_CHANGE`)
  > Happens when a property that is being observed changes value.
  (Fields `name` / `data` documented in the fetched `https://mpv.io/manual/stable/` section.)
- Client API observation contract (`src-tauri/vendor/mpv/include/mpv/client.h:1185-1199`, matching `https://raw.githubusercontent.com/mpv-player/mpv/master/include/mpv/client.h`):
  > Property changes are coalesced: the change events are returned only once the event queue becomes empty ... and then only one event per changed property is returned.
  > You always get an initial change notification. ...
  > Normally, change events are sent only if the property value changes according to the requested format.
  > Warning: if a property is unavailable or retrieving it caused an error, `MPV_FORMAT_NONE` will be set ... even if the format parameter was set to a different value.
- `E(MPV_EVENT_FILE_LOADED, "*")` (`player/command.c:4895`) means `file-loaded` is declared as possibly changing every property; the client API still sends a property change only if the value changes according to the requested format (`client.h:1192-1194`). `[VERIFIED]`

---

## 2. End-to-end DrPlay duration data path

### 2.1 mpv → Rust engine → Tauri event
`[VERIFIED]`
1. DrPlay observes `duration` as property id 2 alongside 9 other properties:
   - `src-tauri/src/mpv/mod.rs:45-75` (`OBSERVED_PROPERTIES`, line 66 `(2, "duration")`).
   - libmpv path registers every observed property at engine setup before starting the event thread: `src-tauri/src/player/engine/lifecycle.rs:166-199` (`mpv_observe_property` at 170-175; event thread starts at 187-198).
   - legacy sidecar path sends `observe_property` for the same list at spawn: `src-tauri/src/mpv/mod.rs:239-254`.
2. Event ingress:
   - libmpv event thread handles `MPV_EVENT_PROPERTY_CHANGE` via `dispatch_property` (`src-tauri/src/player/engine/events.rs:47-48,146-172`); converts `MPV_FORMAT_NODE` to JSON or `Value::Null` for unavailable/`MPV_FORMAT_NONE` (lines 153-170).
   - legacy IPC wire parser maps `"property-change"` to `IpcMessage::PropertyChange { name, data }` with missing `data` → `Null` (`src-tauri/src/mpv/ipc/wire.rs:27-37`).
3. Tauri emission:
   - `event_sink` emits `mpv-property` as `{name, data, epoch, conn}` (`src-tauri/src/mpv/mod.rs:89-101`).
   - `mpv-event` carries `{event, reason, error, epoch, conn}` (`mod.rs:96-101`).
   - `load_epoch` advances when the `loadfile` reply is parsed (`src-tauri/src/mpv/ipc.rs:144-164`; libmpv `src-tauri/src/player/engine/wire.rs:163-190`); `conn` is process-monotonic per connection (`mpv/mod.rs:8-15`; `ipc.rs:67-71`). `[VERIFIED]`

### 2.2 Frontend engine controller
`[VERIFIED]`
1. `EngineSession.attachListeners` listens for `mpv-property` and `mpv-event`, drops payloads failing connection/epoch identity, then calls `dispatchPropertyEvent` (`src/lib/mpvAudio/engineSession.ts:219-243`; stale filter `isStaleEnginePayload` at 350-363).
2. `dispatchPropertyEvent` (`src/lib/mpvProtocol.ts:493-515`):
   - `case MPV_PROPERTIES.duration` (`MPV_PROPERTIES.duration = "duration"` at `src/lib/mpvProtocol.ts:38-40`):
     ```ts
     const dur = asNumber(data);
     if (dur !== null) cb.onDuration(dur);
     ```
   - `asNumber` accepts only finite numeric values (`mpvProtocol.ts:334-336`); `null` / unavailable and non-finite values are dropped (initial `null` observation is tested ignored in `src/lib/mpvAudio/index.playbackWiring.test.ts:453-459`).
   - There is **no check of `duration-estimated`**, no tolerance, no stability/debounce, no check of `file-loaded`/`chainReady` or track stage here. `[VERIFIED]`
3. `MpvAudioControllerEvents.buildEventCallbacks` (`src/lib/mpvAudio/events.ts:95-125`):
   - `onDuration(dur)` sets `this.duration = dur` and emits `durationchange { duration: dur }` (lines 122-125). It does not special-case 0 and does not compare with the previous duration.
   - `onTimeUpdate(time)` updates current time, first-audio, and calls `emitTimeupdate(time)` (lines 97-121).
   - `emitTimeupdate(time)` constructs `timeupdate` with `{ currentTime: time, duration: this.duration }` at emission (`events.ts:52-56`; emit throttle `emitTimeUpdateThrottled` in `src/lib/mpvAudio/playbackTimers.ts:43-46` + synchronous `throttled` in `src/lib/mpvAudio/log.ts:14-21`).
   - Every emitted event is tagged with `{trackId: this.currentTrackId, attempt: this.loadAttemptSeq}` at emit time via `eventIdentity` / `tagPayload` (`events.ts:25-50`).
   - `onFileLoaded` only clears the load deadline, marks timing, flushes pending seek ack, and starts the stall reconciler (`events.ts:182-194`); it does **not** read/reconcile/emit duration.
   - `onPlaybackRestart` only marks chain ready / buffering / watchdog (`events.ts:195-205`), not duration.
4. Engine state ownership:
   - `duration` is a plain field on `MpvAudioControllerBase` initialized to 0 (`src/lib/mpvAudio/base.ts:111-112`), exposed via `MpvAudioController.getDuration()` (`src/lib/mpvAudio/controller.ts:61-63`) and facade `AudioController.getDuration()` (`src/lib/AudioController.ts:130-132`). It is not in the zustand store (`PlayerState` at `src/store/playerStore.ts:17-82` has no duration field). `[VERIFIED]`
   - `beginTrack(track)` sets `currentTrackId = track.id`, then `this.currentTime = 0; this.duration = 0;` with **no durationchange emission** (`src/lib/mpvAudio/playback.ts:67-95`, specifically 68-69 and 93-95). It is called after the `loadfile` command reply resolves (`playback.ts:287-303`).
   - `release()`/reload shutdown resets `this.duration = 0` (`src/lib/mpvAudio/controller.ts:165-191`, duration at 190).

### 2.3 PlayerBar / SeekBar local state (primary symptom surface)
`[VERIFIED]`
1. PlayerBar is always mounted by AppShell; hiding for NowPlaying/editor only changes wrapper classes/`inert`, it is not conditionally unmounted (`src/ui/layouts/AppShell.tsx:108-112,189-235`, `<PlayerBar>` at 217-231).
2. `PlayerBar` is memoized; its comparator compares `currentTrack?.id` (not restoreDuration/object identity), `isPlaying`, `playMode`, `isDownloading`, `isQueueOpen` (`src/ui/PlayerBar/PlayerBar.tsx:204-217`). It renders `SeekBar` with `currentTrack` and the singleton `audio` (`PlayerBar.tsx:30,130-136`).
3. `SeekBar` owns the total duration as **local React state** (`const [duration, setDuration] = useState(0)` at `src/ui/components/SeekBar.tsx:169-172`) plus a `durationRef` mirror (`SeekBar.tsx:111-115`). Its update paths:
   - **Track-id change (render-phase reset):** if `currentTrack?.id !== prevTrackIdRef.current`, it sets `setDuration(currentTrack?.restoreDuration ?? 0)` during render (`SeekBar.tsx:177-184`). This is the only path that seeds from metadata `restoreDuration`.
   - **Active-subscription seed:** on mount / when `[audio, active]` changes, reads `audio.getDuration()` once and sets state/ref if `> 0` and different from `durationRef.current` (`SeekBar.tsx:192-212`, lines 201-205; then paints time/fill from `audio.getCurrentTime()`).
   - **`timeupdate` handler:** `nextDuration = duration > 0 ? duration : durationRef.current; setDuration(nextDuration); durationRef.current = nextDuration;` and updates elapsed text/fill/buffer (`SeekBar.tsx:214-242`). It checks only whether payload duration is `> 0`; it does **not** check `payload.trackId`/`attempt` or `audio.getCurrentTrackId()`.
   - **`durationchange` handler:** `const d = duration > 0 ? duration : durationRef.current; durationRef.current = d; setDuration(d);` (`SeekBar.tsx:273-279`). It also ignores 0 (keeps previous/restore fallback) and does **not** check payload identity or engine track identity.
   - Initial `durationchange` seed on `[audio]`: reads `audio.getDuration()` and sets state/ref when `> 0` and different (`SeekBar.tsx:281-286`). `durationchange` subscription stays live even when `active=false` (`SeekBar.tsx:269-291`).
   - **Track-sync effect `[currentTrack?.id]`:** clears buffer, sets `durationRef.current` to `currentTrack.restoreDuration || duration || 0`, paints restored time/fill, or resets when no track (`SeekBar.tsx:293-327`). It does not call `setDuration`; the comment says the dependency is the track id, not the track object reference (lines 319-327).
   - `totalText = formatTime(duration)` and the total span uses it (`SeekBar.tsx:355-359,404-412`). `[VERIFIED]`
4. There is no `file-loaded`/`chainReady`/`first-audio` gate in SeekBar; a `durationchange` received while loading or paused updates the total immediately (`SeekBar.tsx:273-291`). `[VERIFIED]`

### 2.4 Other surfaces mirroring duration
`[VERIFIED]`
- **NowPlaying SeekBar / VideoPlayerBar:** NowPlaying renders `<SeekBar currentTrack={currentTrack} audio={AudioController.getInstance()} active={isOpen} />` (`src/ui/NowPlaying/NowPlayingStage.tsx:332-340`); VideoPlayerBar renders `<SeekBar ... variant="top" showClocks={false} />` next to `VideoTimeDisplay` (`src/ui/NowPlaying/components/VideoPlayerBar.tsx:140-174`).
- **VideoTimeDisplay** (`src/ui/NowPlaying/components/VideoTimeDisplay.tsx:44-134`): local `ClockState` seeded from `track.restoreDuration` (`30-36`); reset by track id (`56-60`); one-shot engine seed only if `audio.getCurrentTrackId() === trackId` (`70-85`); `durationchange` handler drops foreign track via `isForeignTrackEvent(payload, trackId)` and ignores non-finite/negative; 0 keeps previous (`89-98`); `timeupdate` also foreign-guarded and 0/non-finite keeps previous (`101-118`); renders `formatTime` or `--:--` (`126-134`).
- **PiP:** `usePipState` publishes `duration: safePlaybackTime(audio.getDuration())` on its ~4/s publisher (`src/hooks/usePipController/usePipState.ts:171-190`; line 175). `PipSeekBar` receives duration as a prop, formats `duration > 0 ? formatTime(duration) : "--:--"` (`src/ui/PipSeekBar.tsx:278`), and syncs `durationRef`/paint effect from props (`227-265`).
- **Media Info dialog:** `getMediaInfo` reads mpv property `"duration"` via `MPV_CONTROL_PROPERTIES.duration` (`src/lib/mpvControl/ipc.ts:45`; used in `src/lib/mpvControl/mediaInfo.ts:25-62`); dialog formats with floor (`src/ui/NowPlaying/components/MediaInfoDialog.tsx:30-40`).
- **SMTC / Windows media flyout:** `useMediaControls` uses `knownDuration` for finite positive values (`src/hooks/useMediaControls.ts:49-53`); `readTimeline(audio, track, engineDurationOverride)` checks `audio.getCurrentTrackId() !== track.id` and falls back to `restoreDuration`/position, otherwise chooses `engineDurationOverride ?? audio.getDuration()` then `restoreDuration` (`useMediaControls.ts:64-89`); the `currentTrack/isPlaying` effect pushes a snapshot (`193-213`); the tick effect subscribes `timeupdate`, `progress` (1 s throttle), `durationchange`, `first-audio` (immediate), filters foreign events via `isForeignTrackEvent` (line 231), and pushes position+duration only when `engineBackedDuration` (240-249; durationchange/first-audio at 256-261). Rust receives `MediaControlsUpdate.duration: Option<f64>` (`src-tauri/src/media_controls.rs:44-57`, duration line 52), clamps position to duration (`media_controls.rs:141-153`), with clamp test `420-426`.

### 2.5 Metadata duration, persistence, and audit #9 fallback
`[VERIFIED]`
- `Track` has optional `restoreTime` / `restoreDuration` (`src/types.ts:15,62-63`). It is populated in these places:
  1. Telegram metadata at play commit: `usePlayerTrackPlayback.ts:373-380` sets `restoreDuration: telegramMetadata.durationSecs`.
  2. Async metadata prefetch after `first-audio` or fallback timer (`usePlayerTrackPlayback.ts:406-452`): `getTrackMetadata(...)` returns metadata; if `metadata.duration` truthy it updates store currentTrack with `restoreDuration: metadata.duration` (lines 437-443). Comment at line 412 states "restoreDuration only feeds SeekBar text + session."
  3. Metadata pipeline only trusts real durations: `fetchPipeline/index.ts:367-399` computes `hasEmbeddedTag`, `cbrDuration`, `hasRealDuration`, returns `duration: hasRealDuration ? ... : 0` and `durationEstimated: !hasRealDuration`; `hasEmbeddedDurationTag` checks Xing/Info for clamped MP3 (`pipelineHelpers.ts:57-78`); `CachedMetadata` carries `duration` and `durationEstimated` (`src/utils/metadata/types.ts:58-59`). QueueRow uses `durationEstimated` to show `–` instead of a fake time (`src/ui/PlayerBar/QueueRow.tsx:249-253`). `durationEstimated` is **not** part of `Track` or the mpv event path.
  4. Session restore: cold restore reads `lastSession.duration` into `restoreDuration` (`usePlayerSession.ts:403-413`); live-engine boot adoption uses `snapshot.duration ?? lastSession?.duration ?? liveTrack.restoreDuration ?? 0` into `restoreDuration` (`usePlayerSession.ts:316-327`).
  5. Session save uses engine duration first, else restoreDuration: `const duration = audio.getDuration() || currentTrack.restoreDuration || 0` (`usePlayerSession.ts:509-525`, lines 516-518), with the explicit load-window fallback comment (`516-520`); save is gated on `audio.getCurrentTrackId() === currentTrack.id` (`510-514`).
- Audit #9 fix (`docs/player-mechanism-audit.md:129-149,272`; commit `daa7989c` "fix(player): keep duration fallback and save session during load"): SeekBar/VideoTimeDisplay keep the restoreDuration fallback when engine duration is 0 (`SeekBar.tsx:183,215-219,273-279`; `VideoTimeDisplay.tsx:89-98,101-117`), and `usePlayerSession` keeps restoreDuration on engine 0 (`usePlayerSession.ts:516-520`). The fix deliberately does **not** prefer metadata when the engine later reports a nonzero duration; the first nonzero engine duration overwrites the SeekBar value (`SeekBar.tsx:274-278`). `[VERIFIED]`
- **Important verified fact:** a same-id metadata update (`setCurrentTrack(prev => ({...prev, restoreDuration: metadata.duration}))`, `usePlayerTrackPlayback.ts:437-443`) does **not** change PlayerBar's SeekBar duration after engine duration was set: PlayerBar memo bails when `currentTrack.id` is unchanged (`PlayerBar.tsx:204-217`); even if a parent re-render reaches SeekBar, its render-phase reset and `[currentTrack?.id]` effect depend on id only (`SeekBar.tsx:177-184,293-327`). Thus metadata prefetch alone cannot explain a B→A duration revert in PlayerBar after engine took over; it can explain the initial metadata/persisted A value and disagreement with engine B. `[VERIFIED code path; runtime consequence inference]`

### 2.6 Formatting / rounding
`[VERIFIED]`
- PlayerBar total uses `formatTime` (`SeekBar.tsx:2,358`): `src/utils/formatTime.ts:1-13`:
  - non-finite or negative → `"0:00"` (lines 2-4);
  - `hrs = Math.floor(seconds / 3600)`, `mins = Math.floor((seconds % 3600) / 60)`, `secs = Math.floor(seconds % 60)` (lines 5-7);
  - hours rendered only if `hrs > 0` (lines 9-12).
  - Tests assert floor (`src/utils/formatTime.test.ts:33-35`: `formatTime(90.5) === "1:30"`) and rollover at 60/3600 (`13-23`).
- Other formatters use floor too: `MediaInfoDialog.formatDuration` (`MediaInfoDialog.tsx:30-40`); `MainContent/utils/formatDuration.ts:1-10` (used by QueueRow `QueueRow.tsx:16,252`).
- There is **no rounding-to-nearest and no display hysteresis**. Consequently a stable duration cannot flip by itself; a tiny underlying difference only matters if it crosses an integer-second boundary (e.g. `239.999` → `3:59` vs `240.001` → `4:00`; `3599.9` → `59:59` vs `3600.1` → `1:00:00`), and floor truncates downward so an actual 1–2 s delta can display as 1–3 s difference at boundaries. `[VERIFIED formatter behavior; boundary examples are arithmetic]`

---

## 3. Evaluation of candidate mechanisms

### 3.0 Ranking summary

| Rank | Mechanism | Can explain 1–2 s jump? | Can explain return to previous duration? | Status |
|---|---|---|---|---|
| 1 | Engine `duration` estimate updates (mpv `MP_EVENT_DURATION_UPDATE`) accepted immediately by DrPlay | **Yes** — verified mpv estimate + runtime duration update path | **Plausible** — if initial engine estimate B is corrected upward C near/equal to prior metadata A, display reads A→B→A-like; mpv source only raises duration, so literal B→A decrease by mpv alone is not evidenced | Components **Verified**; exact symptom **Inference** (no runtime capture) |
| 2 | Metadata/persisted `restoreDuration` (A) vs engine duration (B) precedence (audit #9) | **Yes** — A shown from track/session, then engine B overwrites | **No by itself** — same-id metadata updates don't reach PlayerBar SeekBar; only one-way A→B. Could look like return if engine later settles near A (combines with #1) | Sources/priority **Verified**; return path **Refuted/Inference** |
| 3 | `file-loaded` / stable-window gating absent | **Yes** (updates allowed pre/post file-loaded) | **Only partial** — a file-loaded-only gate would miss post-load corrections; a stability window would smooth the transient | Code gaps **Verified**; mitigation **Inference** |
| 4 | Ignore small transient deltas / tolerance | **Could suppress** 1–2 s transient | Would delay/hide both transient and legitimate correction; no current implementation | Current absence **Verified**; design tradeoff **Inference** |
| 5 | Rounding boundary / display hysteresis | **Amplifies** small differences across second boundaries; 1–2 s actual jump exceeds floor artifact | **No** — stable value + deterministic floor cannot oscillate; needs underlying value/source oscillation | Formatter **Verified**; hysteresis **Inference** |
| 6 | Stale/foreign/track-mismatch duration event or load-window race (extra) | **Yes** at load/track switch | **Plausible** transient old/new/old during switch/load; not proven same-track while playing | Guard gaps **Verified**; symptom causality **Inference** |
| 7 | `duration-estimated` property | N/A | N/A | **Refuted** — property absent in mpv v0.41.0/master/shipped commit and DrPlay |

### 3.1 Candidate 1 — mpv `duration` estimated updates vs `duration-estimated`
- **Verified facts:** mpv manual explicitly calls `duration` an estimate (`https://mpv.io/manual/stable/`; `input.rst#L2347-L2350`). mpv emits `MP_EVENT_DURATION_UPDATE` for `duration` (`command.c#L4910`) when `DEMUX_EVENT_DURATION` is set (`loadfile.c#L428-L429`); `demux.c#L2282-L2295` can raise `demuxer->duration` as higher audio/video PTS are demuxed, and `demux_lavf.c#L1683-L1701` initializes duration from `AVStream`/`AVFormatContext` durations (which FFmpeg may have estimated from bitrate — `avformat.h` enum). `update_demuxer_properties` runs during load before `file-loaded` (`loadfile.c#L2000`, `#L2040`) and every playloop iteration (`playloop.c#L1288`). DrPlay observes `duration` (`src-tauri/src/mpv/mod.rs:64-75`), forwards every finite numeric value immediately (`src/lib/mpvProtocol.ts:511-514`; `src/lib/mpvAudio/events.ts:122-125`; `src/ui/components/SeekBar.tsx:273-291`) with no stability/exactness flag. `duration-estimated` does not exist in mpv (Section 1.2); DrPlay has no reference to it.
- **Can it explain the symptom?** `[INFERENCE]` Yes, with a concrete sequence consistent with “jump 1–2 s then return”: (1) UI initially shows metadata/persisted `restoreDuration` A (or previous stable value) via `SeekBar.tsx:177-184`; (2) mpv's first `duration` reading is an estimate B ~1–2 s off (e.g. FFmpeg bitrate/container estimate from `demux_lavf.c:1698-1701`), immediately replacing A with B (`SeekBar.tsx:274-278`); (3) while loading/demuxing (even before playback) mpv's `demux.c:2282-2295` raises duration to actual highest PTS C, and `MP_EVENT_DURATION_UPDATE` pushes C; if C displays the same integer seconds as the original A, the user sees A→B→A-like “jump then return.” The pre-play timing is supported by `update_demuxer_properties` running before `file-loaded` (`loadfile.c#L2000` vs `#L2040`) and demuxing occurring in the playloop (`playloop.c#L1288`); DrPlay does not gate duration on `file-loaded` (`events.ts:182-205`; `SeekBar.tsx:273-291`). `[INFERENCE for runtime occurrence; VERIFIED for all code/doc steps]`
- **Limits / contradiction check:** inspected mpv source has no runtime **downward** duration update for an existing demuxer: `demux.c#L2289` only accepts `duration > in->d_thread->duration`; `demux_lavf.c#L1701` assigns once at open. Unavailable duration is reported as `MPV_FORMAT_NONE`/`null` (`client.h:1196-1199`), which DrPlay drops (`mpvProtocol.ts:511-514`), not as a revision. Therefore a literal `B → A` decrease emitted solely by mpv `duration` within one unchanged file is **not** supported by inspected mpv source; the “return” more plausibly comes from convergence to the original metadata-like value (C≈A), rounding, or a second UI/source path. `[VERIFIED source limitation; INFERENCE]`

### 3.2 Candidate 2 — Metadata duration vs engine duration precedence (audit #9)
- **Verified facts:** Two independent duration origins feed PlayerBar:
  1. `currentTrack.restoreDuration` from metadata prefetch/Telegram/session (`src/hooks/player/usePlayerTrackPlayback.ts:373-380,437-443`; `src/hooks/player/usePlayerSession.ts:403-413,316-327`), seeded on track-id change (`SeekBar.tsx:177-184`).
  2. Engine `duration` from mpv via `audio.getDuration()` / `durationchange` / `timeupdate` (`SeekBar.tsx:192-212,214-219,273-286`; `AudioController.ts:130-132`; `mpvAudio/events.ts:52-56,122-125`).
  - Precedence in SeekBar is: `restoreDuration` until a nonzero engine duration arrives, then engine always wins; engine 0 never erases `durationRef` (`SeekBar.tsx:183,215-219,274-279`). This is exactly the audit #9 fallback fix (Section 2.5; `docs/player-mechanism-audit.md:149`, item 5, and commit `daa7989c`).
  - `useMediaControls` uses a slightly different precedence: engine duration if engine track id matches and `durationOverride ?? getDuration()` is known positive, else `restoreDuration` (`useMediaControls.ts:64-89`); on `timeupdate` it only pushes duration when engine-backed (`240-249`).
  - `VideoTimeDisplay` is engine-first with per-track foreign guard and 0 fallback (`VideoTimeDisplay.tsx:70-118`).
- **Can it explain jump + return?** `[VERIFIED]` A metadata/persisted duration A differing by 1–2 s from mpv's duration B is realistic and produces an initial A→B change at load. `[VERIFIED/INFERENCE]` It does **not** by itself produce B→A return after engine B is shown: metadata prefetch updates only `restoreDuration` on the same track id (`usePlayerTrackPlayback.ts:437-443`), while PlayerBar bails memo on same id (`PlayerBar.tsx:204-217`) and SeekBar ignores same-id `restoreDuration` changes (`SeekBar.tsx:177-184,319-327`). A return could only happen if (a) engine duration later converges to a value displaying like A (Candidate 1), or (b) SeekBar remounts/track id changes back (not found for PlayerBar during normal playback; AppShell keeps it mounted: `AppShell.tsx:108-112,189-235`). Thus “prefer metadata until engine exact/stable” is a sensible fix direction, but metadata trust is imperfect (metadata pipeline itself rejects estimated durations and leaves duration 0: `fetchPipeline/index.ts:367-399`; `restoreDuration` may be last session's engine duration: `usePlayerSession.ts:410-412,516-518`). `[VERIFIED code; INFERENCE for symptom]`

### 3.3 Candidate 3 — Only accept duration change after `file-loaded` / stable window
- **Verified facts:** No such gate exists in DrPlay:
  - `dispatchPropertyEvent` forwards duration immediately regardless of file state (`mpvProtocol.ts:511-514`); `EngineSession` filters only conn/epoch (`engineSession.ts:350-363`).
  - `onDuration` updates `this.duration` and emits immediately (`events.ts:122-125`); `onFileLoaded` does not reconcile or gate duration (`events.ts:182-194`).
  - `SeekBar` `durationchange` effect is always live (not gated on `active` or load stage) and updates state immediately (`SeekBar.tsx:267-291`); `timeupdate` also updates duration (`214-219`).
- **mpv timing:** `duration` can be notified before `file-loaded` (`loadfile.c#L2000` calls `update_demuxer_properties` before `mpv_notify(MPV_EVENT_FILE_LOADED)` at `#L2040`) and after `file-loaded` while demuxing in `run_playloop` (`playloop.c#L1288`; `demux.c#L2282-L2295`). `file-loaded` is documented as “after a file was loaded and begins playback” (`input.rst#L1928-L1929`), not as a promise that duration is final. `[VERIFIED]`
- **Verdict:** A `file-loaded`-only gate would block pre-load turbulence but would **not** stop the most plausible correction after `file-loaded` (Candidate 1), which occurs during playback/demuxing. A stable-window/debounce (e.g. accept after N consistent values or after `file-loaded` + stability delay) is more aligned with mpv semantics, but any delay must not break seek clamping/EOF guard (`playback.ts:342-355` uses engine `this.duration`). `[VERIFIED facts; INFERENCE recommendation]`

### 3.4 Candidate 4 — Ignore small transient deltas
- **Verified facts:** No delta tolerance exists anywhere: `dispatchPropertyEvent` accepts any finite number (`mpvProtocol.ts:511-514`); `events.ts:122-125` emits all; SeekBar only special-cases `duration > 0` (`SeekBar.tsx:214-219,274-279`). Tests explicitly assert consecutive durationchanges 240→260 are both applied in SMTC (`useMediaControls.test.tsx:534-538`) and durationchange 100→101 affects fill in SeekBar tests (`SeekBar.progress.test.tsx:343-350`). No test asserts ignoring sub-second/second deltas. `[VERIFIED]`
- **Verdict:** `[INFERENCE]` A tolerance/deadband could suppress a 1–2 s transient, but a fixed threshold trades off hiding genuine estimate corrections (mpv's own duration can legitimately update by 1–2 s; `demux.c#L2288-L2293`). If used, it should be tied to a trusted anchor (metadata duration or last value seen after stable window) and larger genuine changes should still be accepted, otherwise the UI stays stale (affects both display and seek UI). No evidence supports a specific threshold from current code/runtime.

### 3.5 Candidate 5 — Rounding / display hysteresis
- **Verified facts:** All PlayerBar/PiP/video total displays use `Math.floor` (`formatTime.ts:5-7`; `MediaInfoDialog.tsx:30-40`; `formatDuration.ts:1-10`), with floor unit test (`formatTime.test.ts:33-35`). No rounding mode option, no hysteresis, no stable-string hold. `[VERIFIED]`
- **Verdict:** Rounding cannot create oscillation from a stable number; it only makes boundary crossings visible. A 0.4 s source difference can flip displayed seconds by 1 s if it straddles an integer boundary (e.g. 239.999 vs 240.001), and minute/hour boundaries produce bigger-looking changes; an actual 1–2 s delta is larger than a pure floor artifact. Display-level hysteresis (holding the previous formatted string until a new value stabilizes or differs by > threshold) could eliminate perceived flicker, but it masks rather than fixes source disagreement and may delay a real duration correction; it also would not align PlayerBar with PiP/SMTC unless centralized. `[VERIFIED formatter; INFERENCE mitigation]`

### 3.6 Extra mechanism — stale/foreign/load-window events & identity gaps
- **Verified facts:**
  - Event payloads carry identity: `AudioEventIdentity { trackId?, attempt? }` (`src/lib/audioNativeEvents.ts:12-23`), attached at emit time from `currentTrackId` and `loadAttemptSeq` (`src/lib/mpvAudio/events.ts:25-50`). `isForeignTrackEvent` exists (`audioNativeEvents.ts:50-59`) and is used by SMTC (`useMediaControls.ts:231`), `VideoTimeDisplay` (`VideoTimeDisplay.tsx:64-65,90,103`), PlayerBar buffering (`PlayerBar.tsx:80-86`), and session save (`usePlayerSession.ts:582-587`).
  - `SeekBar` does **not** import/use `isForeignTrackEvent`; its `timeupdate` and `durationchange` subscriptions destructure only duration/currentTime (`SeekBar.tsx:214,274`). It also does not check `audio.getCurrentTrackId()` before seeding from `audio.getDuration()` (`SeekBar.tsx:201-205,282-286`), unlike `VideoTimeDisplay.tsx:70-85` and `useMediaControls.ts:73-88`.
  - `beginTrack` switches `currentTrackId` to the new track and zeroes engine duration before/without emitting a duration reset (`playback.ts:67-95`). Because `events.ts` tags events with the engine's **current** `currentTrackId` at emission time (`events.ts:25-36,38-50`), a duration push produced during/after the load transition can be attributed to the new track even if it reflects old/new demuxer state; `SeekBar` will display it regardless of tag. `[VERIFIED code facts; runtime behavior inference]`
  - Connection/epoch filter (`engineSession.ts:350-363`; Rust `mpv/ipc.rs:144-164`; `player/engine/wire.rs:163-190`) protects against replaced connections and events before the latest `loadfile` reply, but does not distinguish pre-load vs post-load phases within a connection or verify the engine file matches `currentTrack.id` for SeekBar. `[VERIFIED]`
- **Verdict:** `[INFERENCE]` This is a credible contributor for pre-play/load-window flashes (including a stale old duration shown after committing a new track before new duration arrives), and a plausible second mechanism for a transient jump/return at track switches. It is not proven for the reported same-track “while playing” case; runtime event logs are needed. It is also the cheapest clear guard gap to close (use existing identity fields / engine track check).

---

## 4. Existing tests vs missing regression coverage

### 4.1 Existing duration-related tests (verified)
- Engine property → event:
  - `src/lib/mpvAudio/index.playbackWiring.test.ts:381-387`: `fireProperty("duration", 180)` emits `durationchange { trackId:"A", attempt:1, duration:180 }` and sets `getDuration()` to 180.
  - `index.playbackWiring.test.ts:358-379`: `timeupdate` payload carries `{currentTime, duration}`; `453-459`: null initial/late property values are ignored without events.
  - `src/lib/mpvProtocol.ts:511-514` covered indirectly by above; no tests for `duration-estimated` exist (string absent repo-wide).
- SeekBar:
  - `src/ui/components/SeekBar.progress.test.tsx:92-106`: duration state syncs from `durationchange`, seeds from `getDuration()` on mount.
  - `SeekBar.progress.test.tsx:126-150`: drag uses fresh duration when `durationchange` arrives mid-drag.
  - `SeekBar.progress.test.tsx:477-496`: duration 0 does not overwrite `restoreDuration` fallback.
  - `SeekBar.progress.test.tsx:498-520`: track A→B resets previous duration.
  - `SeekBar.progress.test.tsx:523-574`: same-id currentTrack reference change (metadata defer) does not reset fill.
  - `SeekBar.progress.test.tsx:343-350`: duration 100→101 accepted.
- VideoTimeDisplay / SMTC / session / format:
  - `VideoTimeDisplay.test.tsx:115-127` durationchange while paused updates total; `157-188` track reset + ignores late old-track event; `190-208` drops foreign track events; `210-221` 0 keeps restoreDuration; `262-283` inactive keeps durationchange live.
  - `useMediaControls.test.tsx:323-341` engine duration vs restoreDuration fallback; `475-512` switch A→B guarded until engine reports B then durationchange/first-audio; `514-551` durationchange immediate (240→260), 0 keeps previous, foreign track dropped.
  - `usePlayerSession.save.test.ts:395-411` (fallback when engine duration 0); `usePlayerSession.rehydrate.test.ts:119-141`; `usePlayerSession.restore.test.ts:109,179` restoreDuration from session/snapshot.
  - `formatTime.test.ts:33-35` floor behavior; `13-23` minute/hour rollover.
  - `src-tauri/src/media_controls.rs:420-426` position clamp to known duration (unit).
- No test exists for: repeated `duration` updates like `180 → 178.5 → 180` (jump-and-return), tolerance/hysteresis/stability approval, `file-loaded`/load-window gating of durationchange, SeekBar dropping `trackId`/`attempt` foreign events or refusing seed from an engine on another track, or PlayerBar display across an integer-second boundary. `[VERIFIED by absence in grep/search; caveat not exhaustive for dynamically generated tests]`

---

## 5. Recommended fix-plan directions (design options only — NOT implemented)

All options below are `[INFERENCE]` design proposals; no code was changed. All preserve the verified audit #9 restoreDuration fallback.

1. **Option A — Close the guard gaps first (lowest risk, narrow scope):**
   - In `SeekBar` durationchange/timeupdate handlers, ignore events via existing `isForeignTrackEvent(payload, currentTrack.id)` (same pattern as `VideoTimeDisplay.tsx:64-65,90,103` and `useMediaControls.ts:231`), and guard mount/active `audio.getDuration()` seeds with `audio.getCurrentTrackId() === currentTrack.id` (same as `VideoTimeDisplay.tsx:70-75`). Consider also ignoring attempts older than current? `AudioEventIdentity.attempt` is emitted (`events.ts:30-50`) but SeekBar only knows currentTrack; trackId guard is minimal.
   - Pros: uses existing contract/fields, no new mpv property, fixes stale pre-load/track-switch contamination and aligns SeekBar with other surfaces. Cons: does not stop legitimate same-track estimate change B→C (Candidate 1).
2. **Option B — Stable-window / settle policy for engine duration (targets Candidate 1):**
   - Keep showing the current stable value (preferring trusted `restoreDuration` when present) until the engine is on this track AND either `file-loaded` has fired or a short stability window has elapsed with consistent duration readings (e.g. N consecutive identical pushes or a debounce). Only then commit the new engine duration; accept later updates only if they differ beyond a small deadband or remain stable.
   - Pros: directly targets transient estimate B before demuxer convergence; no dependence on nonexistent `duration-estimated`; can be centralized in a small duration-settle helper/hook or engine event layer so PlayerBar/SeekBar, VideoTimeDisplay, SMTC, PiP agree. Cons: file-loaded alone is insufficient (`loadfile.c#L2000` vs `#L2040`; `playloop.c#L1288`), so must include stability/hysteresis; delayed adoption can briefly under/over-report seek clamp/EOF guard (`playback.ts:342-355`) and PIp (`usePipState.ts:175`); needs choice of window/threshold from real logs, and tests for restoreDuration fallback, A→B→C convergence, 0/unavailable, and track switch.
3. **Option C — Trusted metadata precedence with reconciliation:**
   - If `restoreDuration` is known from a trusted source (metadata pipeline only sets real durations: `fetchPipeline/index.ts:367-399`; session save stores `getDuration() || restoreDuration`: `usePlayerSession.ts:516-518`), keep displaying it as anchor and reconcile engine duration only when difference exceeds a tolerance/requires stability; if they differ by 1–2 s, hold metadata until engine stays consistent near either value. Pros: matches “prefer known metadata until engine duration exact/stable”; avoids flicker at load. Cons: no mpv exactness flag; metadata may itself be stale/absent or previously engine-derived; long files/streams where engine is right but metadata wrong would show wrong total until resolved; must propagate same policy to PiP/SMTC/VideoTimeDisplay for consistency.
4. **Option D — Display-level hysteresis / formatting stabilization (cheapest visual mitigation, not root fix):**
   - Hold the formatted total until a new duration is stable for a short window, or show nearest/stabilized text; `formatTime` floor stays tested (`formatTime.test.ts:33-35`). Pros: removes visual flicker with minimal scope; doesn't change engine/seek truth. Cons: masks source disagreement; can show a stale total longer; 1–2 s real correction still needs a settle policy; if applied only in PlayerBar, NowPlaying/PiP/SMTC still show different values.
5. **Rejected option:** subscribe to or depend on `duration-estimated` — verified absent from mpv `v0.41.0` and `master` and shipped `fffe7a23a`; not available without changing mpv engine/build. Also do not treat `duration/full` as solving this: it only preserves milliseconds, not exactness (`input.rst#L2347-L2355`); DrPlay already gets double from `property_time` (`command.c#L700-L732`).
6. **Instrumentation before choosing a policy:** capture `mpv-property` duration events with timestamp, trackId/attempt, conn/epoch, and compare against current `restoreDuration`/metadata duration and display text over a repro run; this distinguishes Candidate 1 (B→C convergence) from Candidate 2/6 (stale/source switch). No runtime capture was available in this audit (no running app process).

---

## 6. Evidence gaps / open questions / what could not be verified

- **No runtime repro/log:** No `drplay`/`mpv` process was running (`Get-Process` empty) and Playwright could not attach to a live app; no timestamped sequence of `mpv-property {name:"duration"}` values was captured. Therefore exact A/B/C values, whether the displayed delta crosses a floor boundary, and whether the “return” is engine convergence vs stale/source switch remain `[INFERENCE]`.
- **Observability of mpv internals for Drive/Telegram streams:** the stream proxy forwards `Content-Length`/`Content-Range` when upstream provides them (`src-tauri/src/stream_proxy/response.rs:26-32,57-62`), so whether FFmpeg emits a bitrate-estimated duration B initially for the owner's files was not verified for actual media. Candidate 1 is supported by mpv/FFmpeg source semantics but not proven for the exact files.
- **Inspection of shipped mpv commit:** verified the DLL version string `v0.41.0-1206-gfffe7a23a`; fetched the six relevant files at commit `fffe7a23a` and also inspected full `v0.41.0`/`master` trees for `duration-estimated`. Did not run a live mpv CLI/IPC experiment to observe property event ordering (no modification made; optional read-only runtime experiment not available).
- **`duration-estimated` seed:** unverified/absent in official mpv; could not determine where the seed came from (possibly FFmpeg internal estimation enum or another player). No such property exists in DrPlay code either (`rg` exit 1).
- **Metadata duration accuracy:** `fetchPipeline` only stores real durations (`fetchPipeline/index.ts:367-399`), but `restoreDuration` can come from previous session's engine duration (`usePlayerSession.ts:410-412,516-518`), so an A value may itself be an earlier estimate, not ground truth. Live metadata cache values were not inspected.
- **Graph coverage caveat:** `check_index_coverage` returned 20/35 paths in the first page, all `no_recorded_issue`/`metadata_match`; index has `parse_partial` 129 files and `not_indexed` 78 files. All cited claims were verified by direct source reads/greps, not graph alone; graph absence is not proof of completeness.
- **No tests/typecheck run:** read-only audit; no test or typecheck was necessary/executed. TDD evidence is N/A (no code change).
- **Open question for owner:** does the “jump then return” happen (a) only once shortly after track selection/load, before first audio, (b) repeatedly at specific times during playback, or (c) at track switches? A single log capture of `duration` property pushes vs displayed `SeekBar` text would resolve which mechanism (1 vs 6 vs 2) dominates.

---

## 7. Sources

### 7.1 Official / external URLs fetched or directly read
- `https://mpv.io/manual/stable/` (fetched via `parallel-search.web_fetch`) — `duration`, `duration/full`, `file-loaded`, `property-change`, observe_property.
- `https://mpv.io/manual/master/` (direct HTTPS fetch) — same duration wording.
- `https://raw.githubusercontent.com/mpv-player/mpv/master/DOCS/man/input.rst` (fetched via `parallel-search.web_fetch` + tarball) and GitHub line anchors:
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L1928-L1929` (`file-loaded`)
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L2007-L2008` (`property-change`)
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/DOCS/man/input.rst#L2347-L2355` (`duration`, `duration/full`)
- `https://raw.githubusercontent.com/mpv-player/mpv/master/player/command.c` (fetched via `parallel-search.web_fetch`) and shipped-commit anchors:
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/command.c#L700-L732` (`property_time`, `mp_property_duration`)
  - `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/command.c#L4890-L4910` (`mp_event_property_change`, FILE_LOADED `*`, `E(MP_EVENT_DURATION_UPDATE, "duration")`)
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/loadfile.c#L428-L429` (`MP_EVENT_DURATION_UPDATE` notify)
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/loadfile.c#L2000` + `#L2040` (`update_demuxer_properties` before `FILE_LOADED`)
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/player/playloop.c#L1288` (`update_demuxer_properties` in `run_playloop`)
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/demux/demux.c#L2282-L2295` (runtime upward duration update)
- `https://github.com/mpv-player/mpv/blob/fffe7a23a/demux/demux_lavf.c#L1683-L1701` (open-time duration from streams/container)
- `https://raw.githubusercontent.com/mpv-player/mpv/master/include/mpv/client.h` and local `src-tauri/vendor/mpv/include/mpv/client.h:1185-1199` (observe property semantics, coalescing, initial notification, unavailable `MPV_FORMAT_NONE`)
- `https://raw.githubusercontent.com/mpv-player/mpv/v0.41.0/...` / full `v0.41.0` and `master` source tarballs downloaded to temp and `rg`-searched for `duration-estimated|duration_estimated` (0 matches) and duration property/update code.
- `https://raw.githubusercontent.com/FFmpeg/FFmpeg/master/libavformat/avformat.h` (fetched via HTTPS) — `AVDurationEstimationMethod` / `AVFMT_DURATION_FROM_BITRATE`.

### 7.2 DrPlay source files cited (all read directly; exact lines in text)
- Rust: `src-tauri/src/mpv/mod.rs`; `src-tauri/src/mpv/ipc.rs`; `src-tauri/src/mpv/ipc/wire.rs`; `src-tauri/src/player/engine/lifecycle.rs`; `src-tauri/src/player/engine/events.rs`; `src-tauri/src/player/engine/wire.rs`; `src-tauri/src/media_controls.rs`; `src-tauri/src/stream_proxy/response.rs`.
- Frontend engine/store: `src/lib/AudioController.ts`; `src/lib/mpvAudio/controller.ts`; `src/lib/mpvAudio/base.ts`; `src/lib/mpvAudio/events.ts`; `src/lib/mpvAudio/playback.ts`; `src/lib/mpvAudio/engineSession.ts`; `src/lib/mpvAudio/playbackTimers.ts`; `src/lib/mpvAudio/log.ts`; `src/lib/mpvProtocol.ts`; `src/lib/audioNativeEvents.ts`; `src/lib/mpvControl/mediaInfo.ts`; `src/lib/mpvControl/ipc.ts`; `src/store/playerStore.ts`; `src/types.ts`.
- Frontend hooks/UI: `src/hooks/useMediaControls.ts`; `src/hooks/player/usePlayerTrackPlayback.ts`; `src/hooks/player/usePlayerSession.ts`; `src/hooks/usePipController/usePipState.ts`; `src/ui/layouts/AppShell.tsx`; `src/ui/PlayerBar/PlayerBar.tsx`; `src/ui/PlayerBar/TrackInfo.tsx`; `src/ui/PlayerBar/QueueRow.tsx`; `src/ui/components/SeekBar.tsx`; `src/ui/components/SeekClock.tsx`; `src/ui/NowPlaying/NowPlayingStage.tsx`; `src/ui/NowPlaying/components/VideoPlayerBar.tsx`; `src/ui/NowPlaying/components/VideoTimeDisplay.tsx`; `src/ui/NowPlaying/components/MediaInfoDialog.tsx`; `src/ui/PipSeekBar.tsx`; `src/utils/formatTime.ts`; `src/ui/MainContent/utils/formatDuration.ts`; `src/utils/metadata/pipelineHelpers.ts`; `src/utils/metadata/fetchPipeline/index.ts`; `src/utils/metadata/types.ts`.
- Tests read/cited: `src/lib/mpvAudio/index.playbackWiring.test.ts`; `src/lib/mpvProtocol.ts` related tests; `src/ui/components/SeekBar.progress.test.tsx`; `src/ui/NowPlaying/components/VideoTimeDisplay.test.tsx`; `src/hooks/useMediaControls.test.tsx`; `src/hooks/player/usePlayerSession.save.test.ts`; `src/hooks/player/usePlayerSession.rehydrate.test.ts`; `src/hooks/player/usePlayerSession.restore.test.ts`; `src/utils/formatTime.test.ts`; `src/ui/PlayerBar/PlayerBar.fillRounding.test.tsx`.
- Prior audit/fix context: `docs/player-mechanism-audit.md` (Phase 4 lines 129-149, roadmap line 272); `.agent/player-mechanism-fix-plan.md:9-23`; commit `daa7989c`.

### 7.3 Audit command evidence (read-only)
- `git rev-parse --short HEAD` → `da217f7d`; initial `git status --short` → `?? .agent/`, `?? docs/player-mechanism-audit.md` (pre-existing untracked); `docs/playerbar-duration-jump-audit.md` absent before creation.
- `rg -n "duration-estimated" src src-tauri/src docs .agent` → no matches (`RESULT=1`).
- `rg -n "duration-estimated|duration_estimated"` over mpv `v0.41.0` and `master` tarballs and `fffe7a23a` fetched files → no matches.
- `FileVersionInfo` of `src-tauri/bin/libmpv-2.dll` → `v0.41.0-1206-gfffe7a23a`.
- `Get-Process` matching `^(drplay|mpv)$` → none.
- No source/test/config file written; only this Markdown report created.
