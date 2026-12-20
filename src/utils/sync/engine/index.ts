/**
 * ONE sync cycle: read the cloud documents, merge them with this machine's
 * state, write back what the merge decided, and report a per-part outcome.
 *
 * This is the ENGINE only — no React, no timers, no `setInterval`, no UI. Those
 * belong to the hook (slice 5b), which is also the only place allowed to decide
 * WHEN a cycle runs. Keeping the engine imperative means a test can drive an
 * exact sequence of cycles without waiting on a scheduler.
 *
 * ── Pull before push ───────────────────────────────────────────────────────
 * A push without a read is a blind overwrite: it would publish this device's
 * copy of a row the other device edited more recently. Same order as the
 * skip-segment sync (`src/utils/skipSegments/sync.ts`): GET → merge → PUT, and
 * the PUT itself re-reads through `putDocWithCas`, so a write always merges
 * against the revision it is about to replace (and retries once the other
 * device wins the race).
 *
 * ── Direction ──────────────────────────────────────────────────────────────
 * `pull` never PUTs, `push` never applies a remote value locally (it only merges
 * so the write cannot destroy what the other device already has), `both` does
 * the full round. `push` therefore exists for "upload this device's edits now"
 * without letting the cloud rewrite the local UI mid-session.
 *
 * ── A remote that cannot be READ is not an empty remote ────────────────────
 * Every GET failure (401/network/5xx/unparsable body) stops that part BEFORE any
 * merge: merging against `null` would treat "the cloud has rows" as "the cloud
 * has nothing", which is how a sync deletes data. The same rule applies to a
 * document of an UNKNOWN shape (`v: 2`): `./syncDocs` parses it as `null`, and
 * the engine then leaves both sides untouched instead of republishing this
 * machine's copy over a document a newer app version owns.
 *
 * ── Clock ──────────────────────────────────────────────────────────────────
 * Stamps come from `Date.now()`. MDN's High precision timing guide notes `Date`
 * times "are subject to system clock skew or adjustments" and are not
 * monotonically increasing
 * (https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/High_precision_timing),
 * so a stamp may go BACKWARDS mid-session. Nothing here repairs that: the merge
 * rules resolve per key/row with last-write-wins and a tie to the REMOTE copy,
 * so a skewed clock costs one round, never data.
 *
 * The engine deliberately does NOT consult `navigator.onLine` / the `online`
 * event to decide whether to run. MDN calls `navigator.onLine` "inherently
 * unreliable" — a LAN with no internet, a VPN or a firewall can report `true`,
 * and the event only fires when the BROWSER thinks connectivity changed
 * (https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine). The only
 * honest signal is the request itself, so an unreachable Worker surfaces as
 * `offline` from the failed attempt.
 *
 * Nothing here throws: every part is guarded, every failure is classified into
 * `SyncResultKind`, and a lost cycle only leaves the dirty flags for the next
 * one. Logs carry the part/kind and an error NAME — never the token, the
 * account email, or a track/playlist title.
 */

export { runSyncCycle } from "./run";
export { KEEPALIVE_MAX_BYTES } from "./types";
export type {
  PartOutcome,
  SyncDirection,
  SyncRunOptions,
  SyncRunOutcome,
} from "./types";
