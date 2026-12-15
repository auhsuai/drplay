import { db } from "../db/db";
import { showErrorToast } from "./simpleToast";
import { captureError } from "./errorLog";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "./storageKeys";
import { isSyncEnabled } from "./sync/syncSettings";
import i18n from "../i18n";

const PINS_MODULE = "pins";
const PIN_FAILED_TOAST_KEY = "pin_failed" as const;
const UNPIN_FAILED_TOAST_KEY = "unpin_failed" as const;

// Broadcast on pin/unpin so listeners can re-read the persisted state.
export const PINS_UPDATED_EVENT = "pins-updated";

// Same timing hazard as favorites.ts: USER_EMAIL_KEY lands only after the
// best-effort userinfo fetch resolves and is removed on logout, so reads/writes
// during that window would hit the shared "default" bucket. Refuse the
// sentinel: reads return empty, writes are dropped (warn + toast).
function resolveRealUserEmail(): string | null {
  const email = getCurrentUserEmail();
  if (!email || email === DEFAULT_USER_EMAIL) return null;
  return email;
}

// An empty/blank id is never a valid Drive item id: guard before touching the
// DB so a malformed caller cannot create an unreachable row.
function isValidItemId(id: string): boolean {
  return typeof id === "string" && id.trim().length > 0;
}

// Classify a pins persistence error for observability. Returns name + message
// only — never the error object/stack or the account/id, which can leak data.
function classifyPinError(err: unknown): string {
  const name =
    err instanceof Error || err instanceof DOMException ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function dispatchPinsUpdated(): void {
  window.dispatchEvent(new CustomEvent(PINS_UPDATED_EVENT));
}

export async function getPinnedIds(): Promise<string[]> {
  const email = resolveRealUserEmail();
  if (!email) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: "get-skipped-no-email",
    });
    return [];
  }
  try {
    const rows = await db.pins.where("userEmail").equals(email).toArray();
    // Sync tombstones (`deleted: true`) are bookkeeping, not pins.
    return rows.filter((row) => row.deleted !== true).map((row) => row.id);
  } catch (e: unknown) {
    await captureError({
      level: "error",
      source: PINS_MODULE,
      message: `get-failed: ${classifyPinError(e)}`,
    });
    return [];
  }
}

export async function isPinned(id: string): Promise<boolean> {
  if (!isValidItemId(id)) return false;
  const email = resolveRealUserEmail();
  // No real email yet -> nothing can be pinned by this user. No captureError
  // here: pre-login a list may call this per card, so a log would spam.
  if (!email) return false;
  try {
    // Compound PK [userEmail+id]: must not report another account's pin of the
    // same file. A sync tombstone is a REMOVED pin, so it reads as "not pinned".
    const row = await db.pins.get([email, id]);
    return row !== undefined && row.deleted !== true;
  } catch (e: unknown) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: `is-pinned-failed: ${classifyPinError(e)}`,
    });
    return false;
  }
}

export async function pinItem(id: string): Promise<boolean> {
  const email = resolveRealUserEmail();
  if (!email) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: "pin-skipped-no-email",
    });
    showErrorToast(i18n.t(PIN_FAILED_TOAST_KEY));
    return false;
  }
  if (!isValidItemId(id)) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: "pin-skipped-invalid-id",
    });
    return false;
  }
  try {
    const changed = await db.transaction("rw", db.pins, async () => {
      const existing = await db.pins.get([email, id]);
      // A live row is untouched (idempotent). A TOMBSTONE is resurrected: the
      // put below replaces the whole object, so `deleted` cannot survive it.
      if (existing !== undefined && existing.deleted !== true) return false;
      const now = Date.now();
      await db.pins.put({
        id,
        userEmail: email,
        createdAt: now,
        updatedAt: now,
      });
      return true;
    });
    if (changed) dispatchPinsUpdated();
    return true;
  } catch (e: unknown) {
    await captureError({
      level: "error",
      source: PINS_MODULE,
      message: `pin-failed: ${classifyPinError(e)}`,
    });
    showErrorToast(i18n.t(PIN_FAILED_TOAST_KEY));
    return false;
  }
}

export async function unpinItem(id: string): Promise<boolean> {
  const email = resolveRealUserEmail();
  if (!email) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: "unpin-skipped-no-email",
    });
    showErrorToast(i18n.t(UNPIN_FAILED_TOAST_KEY));
    return false;
  }
  if (!isValidItemId(id)) {
    await captureError({
      level: "warn",
      source: PINS_MODULE,
      message: "unpin-skipped-invalid-id",
    });
    return false;
  }
  try {
    // Mirror favorites.ts: with sync ON the removal becomes a TOMBSTONE so it
    // can reach other devices; with sync OFF the row is really deleted.
    if (isSyncEnabled()) {
      const existing = await db.pins.get([email, id]);
      if (existing !== undefined) {
        await db.pins.put({
          ...existing,
          deleted: true,
          updatedAt: Date.now(),
        });
      }
      dispatchPinsUpdated();
      return true;
    }
    await db.pins.delete([email, id]);
    dispatchPinsUpdated();
    return true;
  } catch (e: unknown) {
    await captureError({
      level: "error",
      source: PINS_MODULE,
      message: `unpin-failed: ${classifyPinError(e)}`,
    });
    showErrorToast(i18n.t(UNPIN_FAILED_TOAST_KEY));
    return false;
  }
}

/**
 * Convenience toggle for UI click handlers. Returns whether the flip persisted
 * (the resulting pinned state is observed reactively through `usePinnedIds`).
 */
export async function togglePin(id: string): Promise<boolean> {
  const pinned = await isPinned(id);
  return pinned ? unpinItem(id) : pinItem(id);
}
