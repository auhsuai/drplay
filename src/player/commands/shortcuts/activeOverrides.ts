/**
 * The single in-memory owner of THIS session's chord overrides.
 *
 * WHY a module-scoped store instead of a React context: three consumers that
 * have nothing else in common read the same record — the keydown resolver (a
 * plain module function called from a stable listener), the menu model (built
 * on demand, outside React), and the settings screen (a component). A context
 * would force the resolver and the menu to become consumers of a hook, which
 * would in turn re-create the global keydown listener on every settings change;
 * a module store keeps both call sites synchronous and cheap.
 *
 * WHY hydration is a separate, idempotent step: `readShortcutOverrides` touches
 * localStorage, so it cannot run at import time (the module is loaded before
 * the account is known) and must not run on every read. The app hydrates once
 * at startup; every later write goes through `commitOverrides`, which is the
 * only place that persists. Two calls in the same tick are collapsed by a flag
 * set BEFORE the read, so a listener that re-enters cannot start a second read
 * (React StrictMode double-invokes effects for exactly this class of bug).
 *
 * Nothing here is React, and nothing here reads storage directly: `storage.ts`
 * remains the only module that knows the payload shape or the account scoping.
 */
import { captureError } from "../../../utils/errorLog";
import type { ShortcutOverrides } from "./override";
import { readShortcutOverrides, writeShortcutOverrides } from "./storage";

const SOURCE = "shortcuts/activeOverrides";

/**
 * Current snapshot. A MISSING key means "use the command defaults"; a key whose
 * value is `[]` means "this command has no chord". Consumers must test presence
 * (`Object.prototype.hasOwnProperty`), never truthiness — `override.ts` makes
 * the same distinction, and the two must agree or a rebind silently reverts.
 */
let overrides: ShortcutOverrides = {};

/**
 * Subscribers, notified on every snapshot change. Held in a Set so a component
 * that mounts twice (StrictMode) subscribes twice and unsubscribes cleanly,
 * and so dispatch never calls the same listener twice for one commit.
 */
const listeners = new Set<() => void>();

/** Set before the read, so a re-entrant hydrate cannot start a second one. */
let hydrated = false;

/**
 * A listener is third-party code (a menu rebuild, a settings re-render). If it
 * throws, the remaining listeners must still see the new snapshot, and the
 * failure must be reported once with the error's name/message only — the thrown
 * value is arbitrary and the log is the only artefact that outlives it.
 */
function reportListenerFailure(error: unknown): void {
  const detail =
    error instanceof Error ? `${error.name}: ${error.message}` : "non-error";
  void captureError({
    level: "warn",
    source: SOURCE,
    message: `listener-failed: ${detail}`,
  });
}

/** Iterates a COPY: a listener may unsubscribe itself while we dispatch. */
function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error: unknown) {
      reportListenerFailure(error);
    }
  }
}

/** Current overrides for this session (loaded once at startup). */
export function getOverrides(): ShortcutOverrides {
  return overrides;
}

/**
 * Replace the snapshot (the settings screen calls this after a successful
 * write). Notifies subscribers. Returns whether the storage write landed.
 *
 * The snapshot is adopted even when the write fails: the user's choice must be
 * live for this session (a blocked localStorage must not make a rebind look
 * like it did nothing), and the `false` return tells the caller to toast the
 * fact that it will not survive a restart. `storage.ts` has already logged the
 * reason, so this layer does not log it a second time.
 */
export function commitOverrides(next: ShortcutOverrides): boolean {
  const landed = writeShortcutOverrides(next);
  overrides = next;
  notify();
  return landed;
}

/** Subscribe to snapshot changes; returns an unsubscribe. */
export function subscribeOverrides(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Load from storage into the snapshot. Idempotent; safe to call twice
 * (StrictMode double-effect). Returns the loaded value.
 */
export function hydrateOverrides(): ShortcutOverrides {
  if (hydrated) return overrides;
  hydrated = true;
  const loaded = readShortcutOverrides();
  overrides = loaded;
  notify();
  return loaded;
}

/** Test-only reset: clears the snapshot + listeners WITHOUT touching storage. */
export function __resetOverridesForTest(): void {
  overrides = {};
  listeners.clear();
  // Re-armed so the next hydrate in the same test file reads storage again.
  hydrated = false;
}
