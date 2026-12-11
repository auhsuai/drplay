# Large-file split — move-only refactor (2026-12-11)

Branch `fix/pending-issues`. Local commits `9551b9e` → `cbae30b` (no push).

Rule for every slice: move code verbatim, touch only import/export lines, keep the old
module path working (barrel re-export) unless every import site was updated. No test
expectation was changed anywhere. A slice that could not be split cleanly was left alone
and reported.

## Result (lines before → after)

| File | Before | After | New modules |
|---|---|---|---|
| `src/utils/chapters/classify.ts` | 2526 | 920 | `keywords.ts` (1473), `whitelist.ts` (154) |
| `src/utils/skipSegments/logic.ts` | 823 | 55 | `constants.ts` 30, `validate.ts` 149, `chapters.ts` 300, `decide.ts` 339 |
| `src/ui/PipWindow/usePipViewLifecycle.ts` | 747 | 11 | `pipSkipKeys.ts` 75, `pipWireCompare.ts` 102, `usePipChromeAutoHide.ts` 173, `usePipWindowBridge.ts` 346, `usePipAspectLock.ts` 58 |
| `src/ui/components/SkipSegmentsDialog.tsx` | 864 | 733 | `SegmentRow.tsx` 137 |
| `src/ui/Settings/components/ShortcutsSection.tsx` | 855 | 539 | `shortcutGroups.ts` 102, `ShortcutRow.tsx` 233 |
| `src/hooks/usePipController.ts` | 1224 | 938 | `pipStateReaders.ts` 311 |
| `src/ui/MainContent/MainContent.tsx` | 933 | 745 | `MainHeaderChrome.tsx` 159, `MainContentSurfaces.tsx` 129, `utils/searchSortWire.ts` 37, `utils/searchStatus.tsx` 26 |
| `src/hooks/player/usePlayerSkipSegments.ts` | 791 | 634 | `skipSegmentHelpers.ts` 173 |
| `src/workers/fullSync.ts` | 866 | 654 | `fullSyncRequests.ts` 21, `fullSyncDiagnostics.ts` 55, `fullSyncCommit.ts` 156 |
| `src/lib/mpvAudio.ts` | 1419 | 1419 | none — kept |

## Deliberately kept

> Follow-up (2026-12-11, commits `35b361c` / `b3ede5f`): the timer/throttle and
> seek-ack groups were later split by an **ownership** refactor — see
> `docs/refactor-mpv-audio-ownership.md`. The analysis below records why the
> move-only attempt had to stop, not the final state.

**`src/lib/mpvAudio.ts` (timer/seek/stall group).** Two hard criteria fail:

- `timers` is one registry shared by `buffering`, `watchdog`, `interpolator` and
  `reconciler`, exposed through two public accessors — 23 call sites. `reconciler` alone
  has 11 call sites in the playback lifecycle. Moving that state needs ~24 injected
  dependencies: a peer, not the leaf collaborator that `volume.ts` / `engineSession.ts`
  are.
- The group's fields are declared at 132–174 while `timers` is constructed at 194, so a
  collaborator owning them must be constructed *after* its old declaration point.
  "State lives in the collaborator" and "field init order unchanged" are mutually
  exclusive here.
- `sendSeek` also mutates `throttle.lastTimeUpdate.last = 0` to force one UI emit; no
  getter/setter port expresses that.

**`usePipTransitions` was not created.** The four transitions share `pipTransitionRef`,
`isPipActiveRef`, `depsRef` and `publishPipStateRef`, which are also read/written by the
action listener and the liveness effect. Passing them explicitly means rebuilding every
dep array and the subscribe order — behaviour risk with no line-count benefit.

**`dismissPrompt` / `skipPromptNow` stay in the player hook.** Three external modules
import them from that path; moving them would add churn for no gain.

**`MainHeaderChrome` takes `explorer` / `bulkDownload` as props.** 30 flat props was the
alternative; the two view-model objects keep it presentation-only (no hooks, no store)
without the prop wall.

## Verification

Per slice: baseline scoped tests → rerun after (identical count), `tsc --noEmit`, eslint
on the touched files, prettier check, plus a node script that proves every non-empty line
of each new module exists verbatim in the pre-split blob (differences limited to
`export ` prefixes and import lines).

Final: `vitest run` → 338 files / 6143 tests passed (1 file and 2 tests skipped,
pre-existing); `npm run build` green; `git diff` for the kept slice empty.

## Gotchas

- Adding `export ` can push a moved signature past `printWidth`; prettier then reflows it.
  Accepted only where unavoidable (`statusForHandoff`, `readPipBuffered`) and proven
  token-identical.
- `Recording` lived unexported in `ShortcutsSection.tsx`; a type-only import from
  `ShortcutRow.tsx` needs it exported — additive, erased at runtime, no runtime cycle.
- `PassInvalidatedError` had to move to `fullSyncCommit.ts` and be re-exported by
  `fullSync.ts`; keeping the class in `fullSync.ts` would make `commitPage` import it back
  (cycle).
- Barrels use explicit named re-exports with `export type { … }`. The repo runs
  `verbatimModuleSyntax` + `consistent-type-imports`, so `export *` is not an option for
  types.
- A class string shared by two modules (`DOT_CLASS`) moves with the consumer that owns it
  and is exported; never duplicate the literal.
