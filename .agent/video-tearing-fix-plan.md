# Video tearing + brief artifacts fix — phased plan (ticket 37, owner-confirmed app-leaning)

Type: BUGFIX. Local commits only (no push). Do not commit .agent/ or docs/.

Owner correction 2026-12-22: presentation sync must work at ANY refresh rate (60/75/120/144/240Hz,
VRR included). No hardcoded 60Hz in code/tests. Use actual display refresh; handle runtime refresh
changes (monitor move, fullscreen other display, refresh setting change).

Research (parallel-search, verified docs):
- mpv manual: video-sync=display-resample resamples audio to match display, adjusts speed slightly
  (max video change default 1%, max audio change 0.125%); does not skip/repeat frames; interpolation
  must be enabled explicitly (default no) and needs display-sync; audio-pitch-correction default yes
  inserts scaletempo2 on speed change.
- mpv issue #12338 / #6137: display-resample should not be combined with VRR (pins VRR to max refresh).
  On VRR displays, treat reported refresh as the actual rate; if detection is unavailable, fall back to
  video-sync=audio (never assume 60Hz).
- mpv manual: `display-fps-override` sets display FPS for display-* modes; `display-fps` property may be
  unavailable when VO is libmpv. `--hwdec-software-fallback=<yes|no|N>` default 3.
- render.h: report_swap tells "a frame was flipped at the given time"; calling it at least once informs
  libmpv you use it; inconsistent use = bad playback; SKIP_RENDERING frame still requires report_swap;
  BLOCK_VSYNC expects render or report_swap at vsync.
- WGL_NV_DX_interop spec: Lock/Unlock are synchronization points; sample does GL render -> unlock ->
  D3D access, but Khronos forum recommends glFinish() before unlock. We will use glFinish (or fence
  wait) and measure cost per frame logged at info.
- DirectComposition Commit is async; DWM composes frames at vblank. report_swap is called after
  successful present Commit (not before unlock/copy) so mpv sees flip at present point.

| Phase | Scope | Status |
|---|---|---|
| 1 | Presentation pacing: video-sync=display-resample + interpolation=no + audio-pitch-correction=yes; runtime refresh detection/dynamic update; no 60Hz hardcode; info log effective values; options accepted | done (7454962d) |
| 2 | GL->D3D handoff: sync before wglDXUnlockObjectsNV (glFinish/fence, measure cost); report_swap at actual present; PiP real hasFirstFrame; never bind empty surface before first frame (visible/resize/retarget/fullscreen) | done (f717e540) |
| 3 | Decode artifacts: clean AV1/Pascal software fallback without repeated hwdec failure spam (hwdec-software-fallback + filtered/aggregated log); dropped-frame counters logged at info | done (9b027212) |

Per phase: root-cause evidence, scoped tests, owner-visible result, live-test steps.
Do not change playerbar layout.

## Follow-up 2026-12-22 — Regression: audio lags video (fixed c9a7fe14)

Root cause: display-resample requires vsync-blocked presentation; DComp Commit is async and
report_swap only increments vo_libmpv flip_count, so mpv sampled wall clock after Commit
(plus glFinish) and modeled the wrong vsync clock -> display-resample drove A/V drift from it.
audio-pitch-correction=yes did NOT insert scaletempo2 at speed 1 (disproven by mpv source).
Also refresh detection preferred path.refreshRate over mode vSyncFreq (60 vs 59.94 risk).

Fix: both engines video-sync=audio (audio-master, refresh-independent, VRR-safe); keep
interpolation=no, audio-pitch-correction=yes; drop runtime display-fps-override writes; keep
Phase 2 glFinish + report_swap ordering (tearing fix intact); refresh detection prefers mode
vSyncFreq (diagnostic log only); stats info line adds avsync, total-avsync-change, audio-delay,
audio-speed-correction, video-speed-correction, vsync-ratio. No audio-delay hack, no
DwmFlush/swapchain (N/A for DComp/libmpv).
