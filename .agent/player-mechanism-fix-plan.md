# Player mechanism fix plan — from docs/player-mechanism-audit.md §3

Type: BUGFIX for P0/P1 audit items, with two small persistence/feature additions (#13, #14).
Owner override for #1: on hot reload / WebView reload STOP playback immediately at the
saved position (engine paused on boot if it was playing), UI paused at saved position,
user presses Play to resume. No auto-resume / seamless reattach playing.
Do NOT commit docs/player-mechanism-audit.md or .agent/.

| Slice | Items | Status |
|---|---|---|
| 1 | #3 SMTC revision + #4 Telegram key | done (09482a61, 299d0387) |
| 2 | #5 queue restore membership + shuffle identity | done |
| 3 | #7 seek correctness + #9 duration/reset/save window | done |
| 4 | #1 + #2 boot rehydrate (pause-at-saved) + PiP/fullscreen/volume reconcile | done |
| 5 | #6 rapid-load request token | done |
| 6 | #10 repeat-one intent + SW prefetch truth | done |
| 7 | #8 seek ack via mpv `seeking` | done |
| 8 | #11 source resilience (proxy error consume, 403 quota, backoff) | done |
| 9 | #12 tracks/surface (menu refresh, subtitle toggle serial, video guard, PiP legacy) | done |
| 10 | #13 volume/muted/audioDevice persistence + current-ao loss fallback | done |
| 11 | #14 SMTC timeline/metadata accuracy | done (optional artwork skipped) |

P2 #15/#16 out of scope unless trivially required by a P0/P1 fix.
