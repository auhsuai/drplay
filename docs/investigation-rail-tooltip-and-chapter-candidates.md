# Investigation — why no tooltip on the rail, and why "ask me" never asks

Measured 2026-11-27 in a REAL Chromium (Playwright), not jsdom, by mounting the
shipped components against the real `App.css`:

- `AppShell -> PlayerBar -> SeekBar -> SeekRail` (the surface the user is on), and
- `NowPlayingOverlay -> NowPlayingView -> SeekBar` (full-screen video).

## Bug 1 — reproduced

Store seeded exactly like the user's report: six chapters from the real file
(`Intro 0-26.151`, `Opening 03 26.151-110.544`, `Parte A 110.544-710.543`,
`Parte B 710.543-1314.547`, `Ending 08 1314.547-1385.551`,
`Adelanto 1385.551-1418.016`), every category on `ask`, `hasRealPlayback: true`,
playhead walked forward 0.2 -> 7.8s, real `usePlayerSkipSegments` mounted:

```
{ prompt: null, segments: [], chapters: 6, real: true,
  actions: { intro: "ask", outro: "ask", recap: "ask",
             sponsor: "ask", preview: "ask", other: "ask" } }
pills: 0   bands: 4
```

Four bands painted, six chapters known, prompt never offered. `segments` is
EMPTY: `applyChapterPrecedence` only DROPS user segments, it never adds the
chapter. The player therefore has nothing to act on.

## Bug 2 — measured

Same page, pointer parked at the rail's 50% mark.

| state | `seek-tooltip` in body |
|---|---|
| no prompt (`activePrompt: null`) | YES — `<div data-testid="seek-tooltip" … fixed … z-20>11:49 - Parte A</div>`, rect `{x: 417.6, y: 413, w: 93.8, h: 24}`, parent `BODY` |
| prompt offered (`activePrompt` set) | **MISSING** (portal not mounted at all) |
| prompt cleared again | present again |

So the portalling and the viewport clamp are NOT broken — they are measurably
correct, in the real shell, at the real geometry. The tooltip disappears purely
because of the mount guard:

```tsx
{labelHost.enabled &&
  isHovering &&
  duration > 0 &&
  prompt === null &&     // <-- this
  createPortal(…)}
```

The prompt pill occupies the same strip above the rail; the old code avoided the
collision by standing the tooltip down.

That guard was survivable while prompts were rare. It is not survivable with
chapter candidates: the user's six chapters TILE the whole track, so once a
classified chapter is a skip candidate every instant of playback is inside a
chapter. With all categories on `ask`, `resolvePromptSegment` then returns a
chapter at EVERY position, `prompt !== null` everywhere, and the hover read-out
would be hidden for the entire track — the reported "no tooltip at all".

Fix: always paint the read-out while hovering, and stack the pill ABOVE it so
neither is occluded.

## The two bugs DID interact

`prompt === null` was not merely a plausible suspect — measured above, it is the
whole of Bug 2. Bug 1 is what turned it from a rare nuisance into "no tooltip at
all": making chapters candidates means a chapter is under the playhead at every
instant of a chaptered file, so with a category on `ask` the prompt is
essentially always non-null.

They are fixed independently on purpose:

- Bug 1 is a data-shape bug (chapters never entered the candidate list).
- Bug 2 is a presentation bug (one label hid the other).

Keeping Bug 2's fix independent means the tooltip is correct even for a user who
sets every chapter category to `off` and only has hand-drawn segments, and even
if a future change makes prompts rarer again.

## The chapter id

`chapter:<trackId>:<startSeconds rounded to ms>:<kind|none>` — see
`chapterCandidateId` in `src/utils/skipSegments/logic.ts`. Stable across ticks
and across re-resolutions of the same track, unique per chapter in practice, and
namespaced so it can never collide with a user row
(`crypto.randomUUID()` cannot start with `chapter:`).

Collision (two chapters at the same start, same kind in one track — a malformed
container): both map to one id, so the second is treated as "already skipped"
after the first fires. Benign and local; the alternative (array index) would
shift every id when a chapter disappeared on a re-read, which would make a
dismissal silently apply to a different chapter.
