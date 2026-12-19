/**
 * Persistence for the user's chord overrides — the only module that knows how a
 * `ShortcutOverrides` record looks on disk.
 *
 * WHY the key is ACCOUNT-SCOPED (`${BASE}::${email}`): two Google accounts share
 * one WebView's localStorage. A global key would hand account B the chords
 * account A chose, which is both confusing (B never set them) and unsafe (A may
 * have moved a destructive command onto a chord B presses by muscle memory). The
 * `"default"` sentinel — no real account yet — keeps the bare base key, so the
 * logged-out experience is unchanged and the upgrade path below stays simple.
 *
 * WHY logout does NOT wipe: these are preferences, not session data. Wiping them
 * at logout would silently reset every custom chord on the next sign-in, and the
 * per-account key already prevents any cross-account leak — the next account
 * reads its own key, which it did not write, so it sees `{}`.
 *
 * Reads are TOTAL: a missing key, broken JSON, an unknown payload version, a
 * dropped command id, an illegal chord — each degrades to "treat as unset" and is
 * reported once, with counts and reasons but never with the stored text (a
 * payload can carry a user's own chord choices and must not reach the log).
 */
import { getActiveAccountId } from "../../../utils/activeAccount";
import { isTelegramAccountId } from "../../../utils/accountIds";
import {
  DEFAULT_USER_EMAIL,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "../../../utils/storageKeys";
import { captureError } from "../../../utils/errorLog";
import { PLAYER_COMMAND_IDS } from "../ids";
import { isBindingShapeValid, type KeyBinding } from "./binding";
import { MAX_BINDING_SLOTS, type ShortcutOverrides } from "./override";
import { findReservedChord } from "./reserved";

export const SHORTCUT_OVERRIDES_KEY = "drplay_shortcut_overrides_v1";

export const OVERRIDES_PAYLOAD_VERSION = 1;

export interface ShortcutOverridesPayload {
  v: number;
  overrides: ShortcutOverrides;
}

const SOURCE = "shortcuts/storage";
const READ_LABEL = "shortcut-overrides-read";
const WRITE_LABEL = "shortcut-overrides-write";

/** Membership set for the payload filter; built once, never mutated. */
const KNOWN_COMMAND_IDS: ReadonlySet<string> = new Set(
  Object.values(PLAYER_COMMAND_IDS),
);

/**
 * A real account only. The sentinel means "no account yet", and scoping to it
 * would recreate the shared bucket the scoping exists to avoid — the same
 * refusal `playerPersistence` and `skipSegments/repository` make.
 */
function resolveAccountEmail(): string | null {
  const accountId = getActiveAccountId();
  if (!accountId || accountId === DEFAULT_USER_EMAIL) return null;
  return accountId;
}

function scopedKey(base: string): string {
  const accountId = resolveAccountEmail();
  if (!accountId) return base;
  return `${base}::${accountId}`;
}

/**
 * Scoped key first, then the legacy unscoped key ONCE — the upgrade path for
 * data written before this module existed. Pre-login the two keys are the same
 * string, so the legacy slot is not read twice.
 */
function scopedThenLegacy(base: string): readonly string[] {
  const scoped = scopedKey(base);
  if (scoped === base) return [base];
  // Legacy unscoped overrides belong to the Google/default upgrade path only.
  return isTelegramAccountId(resolveAccountEmail()) ? [scoped] : [scoped, base];
}

/** Counts and reasons only: never the payload, never a command id list. */
function logCorrupt(reason: string): void {
  void captureError({ level: "warn", source: SOURCE, message: reason });
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function describeVersion(value: unknown): string {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  return "non-primitive";
}

/** A stored binding must at least carry a string key before anything else looks at it. */
function isStoredBinding(raw: unknown): raw is KeyBinding {
  if (!isRecord(raw)) return false;
  return typeof raw.key === "string";
}

interface FilterResult {
  overrides: ShortcutOverrides;
  /** Total entries/bindings discarded, so one log line can report the damage. */
  dropped: number;
}

/**
 * Per-entry validation. Keep what is provably safe, discard the rest, report a
 * single aggregate count — a corrupt payload is one problem, not N log lines.
 */
function filterOverrides(raw: Record<string, unknown>): FilterResult {
  const overrides: Record<string, readonly KeyBinding[]> = {};
  let dropped = 0;

  for (const [id, value] of Object.entries(raw)) {
    if (!KNOWN_COMMAND_IDS.has(id)) {
      dropped += 1;
      continue;
    }
    if (!Array.isArray(value)) {
      dropped += 1;
      continue;
    }

    const kept: KeyBinding[] = [];
    for (const entry of value) {
      if (!isStoredBinding(entry) || !isBindingShapeValid(entry)) {
        dropped += 1;
        continue;
      }
      // A chord another surface owns can never become a command binding, even
      // if it was legal when it was written (the reserved list is env-gated).
      if (findReservedChord(entry) !== null) {
        dropped += 1;
        continue;
      }
      kept.push(entry);
    }

    if (kept.length > MAX_BINDING_SLOTS) {
      dropped += kept.length - MAX_BINDING_SLOTS;
      kept.length = MAX_BINDING_SLOTS;
    }

    // An entry that HAD chords and lost all of them to validation is corrupt,
    // not "the user removed everything": the only way to store "no chord" is a
    // literally empty array, which passes through this loop untouched. Falling
    // back to the DEFAULTS is the safe recovery — keeping a manufactured `[]`
    // would silently strip a chord the user never removed.
    if (value.length > 0 && kept.length === 0) continue;

    // Preserve the key even when an individual binding was invalid: the entry
    // still describes a deliberate list, and dropping the key would resurrect
    // the default chord underneath the user's own choice.
    overrides[id] = kept;
  }

  return { overrides, dropped };
}

/**
 * The scoped record, or `{}` when nothing usable is stored. Never throws.
 *
 * The whole payload is validated before any entry is trusted: a non-object or a
 * version this build does not understand means the shape is unknown, so guessing
 * at individual entries could misread data written by a future schema.
 */
export function readShortcutOverrides(): ShortcutOverrides {
  for (const key of scopedThenLegacy(SHORTCUT_OVERRIDES_KEY)) {
    const text = safeLocalStorageGet(key, READ_LABEL, SOURCE);
    if (text === null) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error: unknown) {
      logCorrupt(
        `shortcut-overrides-corrupt: ${error instanceof Error ? error.name : "unknown"}`,
      );
      continue;
    }

    if (!isRecord(parsed)) {
      logCorrupt("shortcut-overrides-corrupt: payload-not-object");
      continue;
    }
    if (parsed.v !== OVERRIDES_PAYLOAD_VERSION) {
      logCorrupt(
        `shortcut-overrides-corrupt: unsupported-version ${describeVersion(parsed.v)}`,
      );
      continue;
    }
    if (!isRecord(parsed.overrides)) {
      logCorrupt("shortcut-overrides-corrupt: overrides-not-object");
      continue;
    }

    const { overrides, dropped } = filterOverrides(parsed.overrides);
    if (dropped > 0) {
      logCorrupt(`shortcut-overrides-dropped: ${String(dropped)}`);
    }
    return overrides;
  }
  return {};
}

/**
 * Persist the record. `false` means the write did not land (storage blocked or
 * over quota); `safeLocalStorageSet` has already logged the reason, so this
 * function stays silent to avoid a duplicate entry.
 *
 * Always writes the SCOPED key for the current account, so a user who edited
 * chords before signing in gets them rewritten under their account on the next
 * save instead of leaving the legacy key authoritative.
 */
export function writeShortcutOverrides(overrides: ShortcutOverrides): boolean {
  const payload: ShortcutOverridesPayload = {
    v: OVERRIDES_PAYLOAD_VERSION,
    overrides,
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(payload);
  } catch (error: unknown) {
    // A cyclic or BigInt-bearing record cannot come from this type, but the
    // function is documented as total and must not throw at the caller.
    logCorrupt(
      `shortcut-overrides-serialize-failed: ${error instanceof Error ? error.name : "unknown"}`,
    );
    return false;
  }

  const key = scopedKey(SHORTCUT_OVERRIDES_KEY);
  safeLocalStorageSet(key, serialized, WRITE_LABEL, SOURCE);

  // Verifying the write needs a read, but that read is an internal detail of a
  // WRITE: routing it through `safeLocalStorageGet` would emit a second warn
  // ("...-read-failed") for the same failure. `getItem` throwing here is already
  // reported by the set above, so the probe stays silent and simply reports
  // "did not land".
  try {
    return localStorage.getItem(key) === serialized;
  } catch {
    return false;
  }
}
