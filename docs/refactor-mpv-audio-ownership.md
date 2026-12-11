# mpvAudio split — ownership refactor (2026-12-11, follow-up)

Branch `fix/pending-issues`, local commits `35b361c` + `b3ede5f` (no push).

Follow-up to `docs/refactor-split-large-files.md`, which kept `src/lib/mpvAudio.ts`
at 1419 lines because a **move-only** split could not express its invariants. This
time the split redesigns state ownership, so moving the code is allowed to change
*where state lives* — never *what the engine does*.

## Why move-only failed

1. Field-initializer order was logic: `timers` (line 194) had to exist before the
   4 machines that take it (`buffering`, `watchdog`, `interpolator`,
   `reconciler`), and every machine closes over ~20 state fields declared *above*
   `timers`.
2. `sendSeek` mutated the throttle in place (`lastTimeUpdate.last = 0`, the
   force-emit sentinel). A getter-only port cannot express that write.
3. One registry is shared by 4 machines + 2 public accessors + 3 engine-armed
   timers, so the owner must exist *before* its consumers.
4. Seek/pending state is reset from many lifecycle points (`beginTrack`,
   `onFileLoaded`, `recoverFromStall`, `onLoadDeadline`, teardown).

## Result

| File | Before | After | Δ |
|---|---|---|---|
| `src/lib/mpvAudio.ts` | 1419 | 1377 | −42 (−3.0%) |
| `src/lib/mpvAudio/playbackTimers.ts` | — | 148 | new |
| `src/lib/mpvAudio/seekAck.ts` | — | 111 | new |

Line count is not the goal here: `mpvAudio.ts` is one state machine, and the two
new modules take real ownership (registry + throttle; seek-ack + queued resume).
The alternative — moving 190 lines of `events` callbacks behind a 20-member
"port" — was rejected: it would turn private engine state into a public surface,
which the task explicitly forbids.

### `playbackTimers.ts` — timer + throttle owner

Owns the ONE `TimerRegistry`, both emit throttle clocks, and the three one-shot
handles the engine arms directly.

| State | Old home | New home | Access |
|---|---|---|---|
| registry | `mpvAudio.ts:194` | `playbackTimers.ts:30` | `timerRegistry` getter (4 machine constructions) |
| throttle clocks | `mpvAudio.ts:187`, reset at 595/1012 | `playbackTimers.ts:33` | `emitTimeUpdateThrottled`, `emitProgressThrottled`, `forceNextTimeUpdate`, private `resetThrottle` |
| `seek-failsafe` | field 137, arm 1032, clear 1056 | `playbackTimers.ts:34,61,74` | `armSeekFailsafe` / `clearSeekFailsafe` |
| `load-deadline` | field 140, arm 1153, clear 1168 | `playbackTimers.ts:35,81,94` | `armLoadDeadline` / `clearLoadDeadline` |
| `video-output-watchdog` | field 161, arm 1190, clear 1199, fire-null 1252 | `playbackTimers.ts:36,101,114` | `armVideoOutputWatchdog` / `clearVideoOutputWatchdog` |

- `resetForTrack()` = clear seek failsafe + load deadline + fresh throttle windows
  (called from `beginTrack`); `release()` = all three + fresh windows (called from
  `teardownReleasedState`). Both are idempotent; every arm clears its own handle
  first.
- Timer **names** are one literal (`PLAYBACK_TIMER_NAMES`) and unchanged, so the
  R1.5 assertions and `mpvAudio.timerRegistry.test.ts` still pin them.
- Fire path still sees its own handle already null: the module nulls it before
  invoking `onFire`, exactly like the old inline callbacks.
- Throttle has no exposed clock object: only `forceNextTimeUpdate()` (which sets
  `last = 0`, the sentinel) and window resets are public.

### `seekAck.ts` — seek-ack + queued resume owner

| State | Old home | New home |
|---|---|---|
| `seekTarget` | `mpvAudio.ts:135` | `seekAck.ts:36` |
| `pendingSeek` | `mpvAudio.ts:131` | `seekAck.ts:37` |
| filter block | `onTimeUpdate` 252-259 | `acceptReport` 66-75 |
| `sendSeek` | 1019-1051 | `request` 48-62 |
| `clearSeekAck` | 1053-1059 | `clear` 101-104 |
| `applyPendingSeek` | 1061-1066 | `flushPending` 93-98 |

Port is 4 calls (`snapToTarget`, `requestSpinner`, `sendSeek`, `onSeekFailed`); the
timer half is the 2-method `SeekTimerPort` that `PlaybackTimers` satisfies
structurally. Call sites: `onTimeUpdate` (filter), reconciler `isBusy`,
`beginTrack` (queue), `onFileLoaded` (flush), `recoverFromStall` (queue),
`onLoadDeadline` (peek, non-consuming), teardown (`release`), public `seek`.

## Explicit initialization

`MpvAudioController` now has a constructor that states the dependency chain that
field order used to encode:

```
playbackTimers → buffering → watchdog → interpolator → seekAck
             → reconciler → events → session → volumeCtrl
```

Every collaborator field is declared without an initializer and assigned in that
order. The only eager cross-read is `session` reading `this.events`; everything
else (`this.events.*`, `buffering.isShown()`, `session.isStarted`, `emit`) is
read inside lazily-invoked callbacks. The constructor also means the timer owner
is built before its consumers without depending on declaration position.

## Invariants (all preserved, verified by the existing tests)

| Invariant | How |
|---|---|
| R1.5 (empty registry after release) | `teardownReleasedState` stops the machines, then `playbackTimers.release()`; `activeTimerCount/Names` delegate to the same registry. Test: 0 timers after `release()`. |
| S1 (seek-ack filter) | `SeekAckController.acceptReport` is the only filter; `forceNextTimeUpdate` is the only force-emit; the 3-timer/no-stacking test still passes. |
| H1 (file-loaded deadline) | Timer owned by `PlaybackTimers`; `armLoadDeadline` still captures `session.epoch` before arming. |
| F8-1 (supersede) | `deadlineSuperseded` untouched; the deadline closure still carries `trackId` + captured epoch. |
| F8-6 (one failure surface) | `failureSurfacedForAttempt` logic untouched. |
| RC1/RC5 (chainReady arms the watchdog) | Same arm sites; watchdog callback unchanged. |
| R3.2 (engine never writes the store) | Untouched; no new writes, `playbackCommit.ts` not modified. |
| Public API | Class name, public methods, events, timer names unchanged. Only `AudioController.ts` imports `MpvAudioController` (grep-verified). |

## Deliberately kept (evidence, not preference)

| Group | Size | Why it stays |
|---|---|---|
| Load-deadline **policy** (`deadlineSuperseded`, `armLoadDeadline` callback, `onLoadDeadline`, `loadRestarts`) | ~60 lines | Touches 13 members across 3 collaborators: `session.isStale/epoch/swapSidecar/trackRestart/clearRestart`, `currentTrackId`, `playbackFinished`, `failureSurfacedForAttempt`, `loadRestarts`, `lastTrack`, `seekAck.peekResume`, `loadTrack`, `failTerminal`, `loadRequestSeq`. A port that wide is a peer, not a collaborator; only its timer moved. |
| Video-output watchdog (`arm`, `clear`, `stillArmed`, `onVideoOutputWatchdog`, `failVideoOutputMissing`) | ~120 lines | ~20 touch points: `playing/paused/playbackFinished/chainReady/lastRealTimePos/lastCurrentVo/lastTrack/duration/voConfigured/loadAttemptSeq/currentTrackId`, `videoOutputWatchdogArmed/RetryTrackId`, `session.isStale/epoch`, `sendCommand`, `loadTrack`, `markPlayback`, `playbackFailure`. Moving it would require exposing engine fields to keep the post-await re-checks honest. Only its timer moved. |
| Stall recovery (`queryStallTruth`, `recoverFromStall`, `handleStallExhausted`, `failTerminal`) | ~80 lines | 12 touch points (`currentTrackId`, `session.port`, `sendCommand`, `seekAck.setPendingResume`, `buffering.request`, `playbackFinished`, machine stop/reset, `playbackFailure`). The polling machine itself (`StallReconciler`) was already extracted; what remains is the engine's terminal policy. |
| `events` map (~190 lines) | — | A factory would need ~20 callbacks or an engine-state object; the latter is the "make privates public" anti-pattern. |

## Verification

Per slice: baseline then post-change scoped tests (19 files: `AudioController`,
`mpvAudio.*`, `playbackTiming`, `timeInterpolator`, `timerRegistry`) —
**237 tests before and after, 0 fail**; `tsc --noEmit`; eslint on the touched
files; prettier check. No full suite, no build, no push (per task limits).
`AudioController.test.ts`'s `?raw` guard list now includes both new modules, so
the DOM-audio guard cannot go silent on them.

Known stale comment (not changed on purpose): `BufferingTracker.ts` and
`mpvAudio.startupSession.test.ts` still name `applyPendingSeek` in prose; the
method is now `SeekAckController.flushPending`. Comment-only, no behavior.

## Risks

- The constructor changes when collaborators are instantiated relative to plain
  field initializers. Verified safe: nothing invokes a callback during
  construction, and `EngineSession`/machines only store their deps.
- `SeekAckPort` duplicates intent that used to be inline; a future change to the
  seek order must be made in `seekAck.ts`, not the engine.
- The registry is still reachable through `timerRegistry` (needed by 4 machines).
  It is the shared resource, not engine state; keep it that way.
