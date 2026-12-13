/**
 * Local BOOKKEEPING of the R2 sync feature (settings stamps, dirty flags, ETag
 * cache, last run status, the answer given to the "restore cloud data?" prompt)
 * — the machine-side state that makes a merge possible without a setter hook on
 * every setting.
 *
 * ── Why every key here is MACHINE-ONLY ─────────────────────────────────────
 * These keys describe THIS installation's relationship with the cloud document,
 * not a user preference: "the snapshot of what I last saw in the cloud", "which
 * part has unpushed edits", "the ETag of the revision I hold". Syncing them —
 * or letting another device's copy win — would make the two devices fight over
 * one bookkeeping slot: a laptop that has not pushed would inherit the desktop's
 * "nothing is dirty" flag and silently DROP its own pending edits, and the
 * desktop's stamps would claim a revision this machine never published. So they
 * belong in `MACHINE_KEYS` (`./syncSettings`) next to the feature's switches,
 * and they are in no allowlist.
 *
 * ── Why a SNAPSHOT instead of a per-setting "dirty" bit ────────────────────
 * Settings are written by a dozen owner modules that know nothing about sync
 * (theme, language, watch bar, shortcuts...), so there is no single setter to
 * hook. The engine therefore remembers the values it last SAW or PUBLISHED
 * (`drplay_sync_settings_snapshot`) and stamps a key as "changed now" whenever
 * the live value differs from that snapshot. Comparing against the last known
 * value is what keeps a converged pair a no-op instead of an endless echo push.
 *
 * ── Clock caveat ───────────────────────────────────────────────────────────
 * Every stamp is `Date.now()` / `toISOString()`: a wall clock the user, the OS
 * and NTP can move. MDN's High precision timing guide states `Date` times "are
 * subject to system clock skew or adjustments ... may not always be
 * monotonically increasing" (unlike `performance.now()`), so a stamp can go
 * BACKWARDS inside one session.
 * https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/High_precision_timing
 * That is why `EPOCH_ISO` exists ("this machine has no stamp for that key, so
 * any real cloud stamp wins") and why the merge rules in `./syncDocs` never
 * trust a stamp alone: a tie goes to the remote copy, and a stale local stamp
 * merely means the other device wins one round instead of data being lost.
 *
 * Nothing here throws: every read validates field by field and falls back to a
 * default, and every write goes through `safeLocalStorageSet` /
 * `safeLocalStorageRemove` (quota or a disabled storage must not break a boot
 * path). No value from this module is ever logged.
 */

import type { SyncDocKind } from "./syncClient";
import {
  DEFAULT_USER_EMAIL,
  safeLocalStorageGet,
  safeLocalStorageRemove,
  safeLocalStorageSet,
} from "../storageKeys";

const LOG_SOURCE = "sync/state";
const READ_LABEL = "sync-state-read";
const WRITE_LABEL = "sync-state-write";

/**
 * "This machine has no stamp for that key" sentinel.
 *
 * An ISO epoch stamp loses every last-write-wins comparison against a real cloud
 * stamp, which is exactly the intended reading: a key this device never stamped
 * (a fresh install, or a setting it has not touched) must let the CLOUD win
 * instead of overwriting it with the local default.
 */
export const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

/** Outcome of one sync cycle, as the UI reports it. */
export type SyncResultKind =
  "ok" | "error" | "offline" | "not-configured" | "unauthorized" | "conflict";

/** Last cycle, persisted so the UI can show it after a relaunch. */
export interface SyncStatus {
  /** Epoch-ms of the cycle, or `null` when nothing ran yet. */
  at: number | null;
  result: SyncResultKind | null;
}

/** Same-window announcement (the DOM `storage` event never fires locally). */
export const SYNC_STATUS_CHANGED_EVENT = "drplay-sync-status-changed";

/** MACHINE-ONLY. Per-setting "when did this device last change it" map. */
export const SYNC_SETTINGS_META_KEY = "drplay_sync_settings_meta";

/** MACHINE-ONLY. Values this device last saw/published, key → raw stored string. */
export const SYNC_SETTINGS_SNAPSHOT_KEY = "drplay_sync_settings_snapshot";

/** MACHINE-ONLY. Which parts have edits that still need a push. */
export const SYNC_DIRTY_KEY = "drplay_sync_dirty";

/** MACHINE-ONLY. Last cycle result (see `SyncStatus`). */
export const SYNC_STATUS_KEY = "drplay_sync_status";

/**
 * MACHINE-ONLY. Which answer THIS INSTALL gave to the "restore cloud data?"
 * prompt, keyed by account email.
 *
 * Why it cannot travel: the question is "has THIS machine already asked me
 * about THIS reinstall", not a preference. Syncing the answer would let one
 * device's "later" silence the prompt on a machine that just installed and
 * never saw it, i.e. the one moment the prompt exists for.
 */
export const SYNC_RESTORE_ANSWERED_KEY = "drplay_sync_restore_answered";

/** The two answers the restore prompt can record. */
export type SyncRestoreAnswer = "sync" | "later";

/**
 * MACHINE-ONLY. ETag of the revision this device holds, per document.
 *
 * One key per document (not one JSON blob) so a corrupt entry can only lose the
 * cache for that document, and so a future document kind needs no migration.
 */
export const SYNC_ETAG_KEYS: Readonly<Record<SyncDocKind, string>> = {
  settings: "drplay_sync_etag_settings",
  "history-watch": "drplay_sync_etag_history_watch",
  "history-collections": "drplay_sync_etag_history_collections",
};

/** The parts a cycle can sync, in the order the engine runs them. */
export const SYNC_PARTS = ["settings", "history", "collections"] as const;

export type SyncPart = (typeof SYNC_PARTS)[number];

/** Every storage key this module owns — the machine-only inventory. */
export const SYNC_STATE_KEYS: readonly string[] = [
  SYNC_SETTINGS_META_KEY,
  SYNC_SETTINGS_SNAPSHOT_KEY,
  SYNC_DIRTY_KEY,
  SYNC_STATUS_KEY,
  SYNC_RESTORE_ANSWERED_KEY,
  ...Object.values(SYNC_ETAG_KEYS),
];

const RESULT_KINDS: readonly SyncResultKind[] = [
  "ok",
  "error",
  "offline",
  "not-configured",
  "unauthorized",
  "conflict",
];

function isResultKind(value: unknown): value is SyncResultKind {
  return (
    typeof value === "string" &&
    (RESULT_KINDS as readonly string[]).includes(value)
  );
}

/**
 * A JSON object read from storage, or `null` when the key is missing, unparsable
 * or holds an array/scalar. Callers re-validate the FIELDS: `JSON.parse` only
 * guarantees syntax, and every one of these keys is hand-editable.
 */
function readJsonObject(key: string): Record<string, unknown> | null {
  const raw = safeLocalStorageGet(key, READ_LABEL, LOG_SOURCE);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A truncated/garbage value is not worth an error-log line: the defaults
    // are correct, and a one-line warn per boot would flood the log.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function writeJsonObject(key: string, value: unknown): void {
  let payload: string;
  try {
    payload = JSON.stringify(value);
  } catch {
    // Only a circular/BigInt value can fail here, i.e. a caller bug. Losing one
    // bookkeeping write is recoverable (the next cycle recomputes it), so this
    // must not escape as a throw.
    return;
  }
  safeLocalStorageSet(key, payload, WRITE_LABEL, LOG_SOURCE);
}

/** A string→string map with every non-string entry dropped. */
function readStringMap(key: string): Record<string, string> {
  const raw = readJsonObject(key);
  const map: Record<string, string> = {};
  if (raw === null) return map;
  for (const [entryKey, value] of Object.entries(raw)) {
    if (typeof value === "string") map[entryKey] = value;
  }
  return map;
}

// ─── Last cycle status ──────────────────────────────────────────────────────

/** Last cycle status; a missing/garbage value reads as "never ran". */
export function readSyncStatus(): SyncStatus {
  const raw = readJsonObject(SYNC_STATUS_KEY);
  if (raw === null) return { at: null, result: null };
  const at = raw["at"];
  const result = raw["result"];
  return {
    at: typeof at === "number" && Number.isFinite(at) ? at : null,
    result: isResultKind(result) ? result : null,
  };
}

/**
 * Persist + announce the last cycle status.
 *
 * The same-window event is dispatched explicitly because a `localStorage.setItem`
 * in THIS window never fires the DOM `storage` event (that one is for the other
 * windows) — same contract as the display-settings setters.
 */
export function setSyncStatus(status: SyncStatus): void {
  writeJsonObject(SYNC_STATUS_KEY, status);
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(SYNC_STATUS_CHANGED_EVENT));
}

/**
 * Subscribe to BOTH ways the status can change: the same-window event above and
 * the cross-window DOM `storage` event (mirrors `subscribeDisplaySettings`).
 *
 * Only this module's keys are forwarded: `localStorage.clear()` reports
 * `key === null` (logout/reset, not a sync result) and is ignored.
 *
 * Returns the disposer, which callers MUST run (effect cleanup).
 */
export function subscribeSyncStatus(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key === null || !SYNC_STATE_KEYS.includes(event.key)) return;
    listener();
  };
  window.addEventListener(SYNC_STATUS_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(SYNC_STATUS_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

// ─── Settings stamps + snapshot ─────────────────────────────────────────────

/** Per-key "last changed here" ISO stamps; garbage entries are dropped. */
export function readSettingsMeta(): Record<string, string> {
  return readStringMap(SYNC_SETTINGS_META_KEY);
}

export function writeSettingsMeta(meta: Record<string, string>): void {
  writeJsonObject(SYNC_SETTINGS_META_KEY, meta);
}

/** The values this device last saw or published (raw stored strings). */
export function readSettingsSnapshot(): Record<string, string> {
  return readStringMap(SYNC_SETTINGS_SNAPSHOT_KEY);
}

export function writeSettingsSnapshot(snapshot: Record<string, string>): void {
  writeJsonObject(SYNC_SETTINGS_SNAPSHOT_KEY, snapshot);
}

// ─── Dirty flags ────────────────────────────────────────────────────────────

/** A flag is on only for the literal `true`; anything else reads as "clean". */
export function readDirtyFlags(): Record<SyncPart, boolean> {
  const raw = readJsonObject(SYNC_DIRTY_KEY);
  const flags: Record<SyncPart, boolean> = {
    settings: false,
    history: false,
    collections: false,
  };
  if (raw === null) return flags;
  for (const part of SYNC_PARTS) {
    if (raw[part] === true) flags[part] = true;
  }
  return flags;
}

/**
 * Remember that `part` has edits the cloud has not received yet.
 *
 * The flag is what survives a failed/offline cycle: the engine only clears it
 * after a WRITE was accepted, so a push that never happened is retried instead
 * of being forgotten.
 */
export function markDirty(part: SyncPart): void {
  const flags = readDirtyFlags();
  if (flags[part]) return;
  flags[part] = true;
  writeJsonObject(SYNC_DIRTY_KEY, flags);
}

export function clearDirty(part: SyncPart): void {
  const flags = readDirtyFlags();
  if (!flags[part]) return;
  flags[part] = false;
  writeJsonObject(SYNC_DIRTY_KEY, flags);
}

// ─── ETag cache ─────────────────────────────────────────────────────────────

/**
 * The ETag of the revision this device holds, or `null` when it holds none.
 *
 * Sending it back as `If-None-Match` is what turns "nothing changed" into a 304
 * with no body: no download, no parse, no merge.
 */
export function readEtag(kind: SyncDocKind): string | null {
  const raw = safeLocalStorageGet(SYNC_ETAG_KEYS[kind], READ_LABEL, LOG_SOURCE);
  return raw === null || raw === "" ? null : raw;
}

/** Store (or forget, with `null`) the ETag of a document revision. */
export function writeEtag(kind: SyncDocKind, etag: string | null): void {
  const key = SYNC_ETAG_KEYS[kind];
  if (etag === null || etag === "") {
    safeLocalStorageRemove(key, WRITE_LABEL, LOG_SOURCE);
    return;
  }
  safeLocalStorageSet(key, etag, WRITE_LABEL, LOG_SOURCE);
}

// ─── Restore-prompt answers ─────────────────────────────────────────────────

const RESTORE_ANSWERS: readonly SyncRestoreAnswer[] = ["sync", "later"];

function isRestoreAnswer(value: unknown): value is SyncRestoreAnswer {
  return (
    typeof value === "string" &&
    (RESTORE_ANSWERS as readonly string[]).includes(value)
  );
}

/**
 * The answer this installation recorded for `email`, or `null` when it has not
 * asked yet.
 *
 * `null` is also the answer for an empty account and for a garbage slot: that
 * makes the prompt reappear once, which is the safe failure (asking again beats
 * silently locking a returning user out of their cloud data).
 */
export function readRestoreAnswer(email: string): SyncRestoreAnswer | null {
  if (email === "") return null;
  const raw = readJsonObject(SYNC_RESTORE_ANSWERED_KEY);
  if (raw === null) return null;
  const answer = raw[email];
  return isRestoreAnswer(answer) ? answer : null;
}

/**
 * Record the answer for `email`, merged into the existing map so a second
 * account — or one account answering again — never erases another one's slot.
 */
export function writeRestoreAnswer(
  email: string,
  answer: SyncRestoreAnswer,
): void {
  // An empty account cannot be asked, and "default" is the signed-out sentinel
  // rather than a real account: the prompt never runs for either one, so an
  // entry there would only be junk in a slot nobody can answer for.
  if (email === "" || email === DEFAULT_USER_EMAIL) return;
  const current = readJsonObject(SYNC_RESTORE_ANSWERED_KEY) ?? {};
  writeJsonObject(SYNC_RESTORE_ANSWERED_KEY, { ...current, [email]: answer });
}
