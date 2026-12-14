# PlayerBar seek row: in flow, padded off the top edge, white clocks in dark

Replaces the "rail pinned to the bar's top edge with a 0px gap" design recorded
in `change-seekbar-pill-and-time-labels.md`. Local commit, not pushed.

## What changed

- **The seek row is IN FLOW, not absolute.** `PlayerBar.tsx` wraps `SeekBar` in
  `<div data-testid="playerbar-seek-row" className="pt-1.5 shrink-0">` and drops
  `variant="top"`, so the row uses the default variant (`items-center`,
  `w-full flex gap-3`). The old `absolute inset-x-0 top-0` pin was what put the
  rail on the bar's top edge and let the line overlap the content above the bar.
- **The bar pays for the row.** Root height `h-20` → `h-[98px]`:
  `98 = 1px border-top + 18px seek row + 79px content row`, where
  `18px = pt-1.5 (6px) + leading-none labels (12px line box)`. The content row
  keeps the height it had (`80 - 1 = 79px`), so the cover, title, transport,
  volume and More menu do not move.
- **`pt-1.5` rather than `pt-1`.** 6px is the smallest pad that keeps the
  in-flow rail's two-sided hit area (`before:-inset-y-[9px]`) inside the bar:
  rail top = `6 + (12 - 6)/2 = 9px`, so the pad lands exactly on the bar's top
  edge. With 4px it would overhang the bar by 2px and swallow presses meant for
  the content above it — the exact problem `variant="top"`'s downward-only pad
  existed to prevent.
- **Labels: white in dark, gray in light.** `SeekBar` grew an opt-in
  `clockClassName?: string` forwarded to `SeekClock` and the `seek-total` span.
  PlayerBar passes `leading-none dark:text-white`; `undefined` (NowPlaying,
  video bar, PiP) leaves `SEEK_TIME_LABEL_CLASSES` (`text-gray-500`) untouched.
  The bar surface is WHITE in the light theme, so light-theme digits must stay
  gray — `dark:text-white` only.
- **Labels centre on the rail's axis** (default variant), instead of being
  top-aligned against the bar edge. Order is unchanged: elapsed — rail — total,
  `gap-3`.
- **Rail look untouched:** `h-1.5 rounded-full`, no hover height, no radius
  changes.
- **Untouched surfaces:** `VideoPlayerBar` still passes `variant="top"` +
  `showClocks={false}` (downward-only hit area intact), NowPlayingStage and PiP
  keep their own markup/`showClocks={false}`.

## Traps worth remembering

- The old T7/T7c assertions (`absolute`, `inset-x-0`, `top-0`, `items-start`,
  `h-20`, no `pt-*`) encoded the top-edge design and were rewritten — they are
  not regressions if they change.
- `VideoPlayerBar.test.tsx` still has a test titled "asks for the same `top`
  variant the PlayerBar uses". The PlayerBar no longer uses `top`; the
  assertion (video bar asks for `top`) is still correct, only the wording is
  stale. Left untouched on purpose (that suite must not be edited).
- Height is `h-[98px]` (arbitrary value); Tailwind v4 emits arbitrary values
  fine and the repo already uses `h-[400px]` / `h-[3px]`.
- `npx.ps1` is blocked by execution policy on this machine — use `npx.cmd`.

## Verified

- Baseline before the change: `vitest run` over
  `PlayerBar.test.tsx`, `SeekBar.test.tsx`, `VideoPlayerBar.test.tsx`
  (no `SeekClock.test.tsx` exists) → 3 files / 201 tests pass.
- RED: 4 failures for the right reasons (`PlayerBar seek row not found`;
  `expected [ 'h-20', ... ] to include 'h-[98px]'`; SeekBar
  `expected [ 'text-gray-500', …(5) ] to include 'dark:text-white'`).
- GREEN: same 3 files → 203 tests pass (2 new SeekBar `clockClassName` tests).
- Also green: `SeekRail.test.tsx`, `PipSeekBar.test.tsx`, `NowPlayingView.test.tsx`,
  `NowPlayingView.videoSurface.test.tsx` → 5 files / 173 tests.
- `npx.cmd tsc --noEmit` clean; `npx.cmd eslint` on the touched files: 0 errors.
