import { isTelegramAccountId } from "./accountIds";
import {
  DEFAULT_USER_EMAIL,
  safeLocalStorageGet,
  safeLocalStorageRemove,
  safeLocalStorageSet,
  scopedAccountKey,
} from "./storageKeys";

/** A real Google account (email) owns the legacy unscoped data once. */
export function isLegacyGoogleAccount(accountId: string): boolean {
  return (
    accountId.trim().length > 0 &&
    accountId !== DEFAULT_USER_EMAIL &&
    !isTelegramAccountId(accountId)
  );
}

function accountKey(baseKey: string, accountId: string): string {
  return accountId === DEFAULT_USER_EMAIL
    ? baseKey
    : scopedAccountKey(baseKey, accountId);
}

// Reads the account-scoped key. For a real Google account whose scoped key is
// missing, migrates the legacy unscoped value once and removes the legacy copy
// so a later Google account cannot inherit it. Telegram never reads legacy.
export function readScopedValue(
  baseKey: string,
  accountId: string,
  label: string,
  source: string = "useDrive",
): string | null {
  const key = accountKey(baseKey, accountId);
  const scoped = safeLocalStorageGet(key, label, source);
  if (scoped !== null || key === baseKey) return scoped;
  if (!isLegacyGoogleAccount(accountId)) return null;
  const legacy = safeLocalStorageGet(baseKey, label, source);
  if (legacy === null) return null;
  safeLocalStorageSet(key, legacy, label, source);
  if (safeLocalStorageGet(key, label, source) === legacy) {
    safeLocalStorageRemove(baseKey, label, source);
  }
  return legacy;
}

export function writeScopedValue(
  baseKey: string,
  value: string,
  accountId: string,
  label: string,
  source: string = "useDrive",
): void {
  const key = accountKey(baseKey, accountId);
  safeLocalStorageSet(key, value, label, source);
  if (isLegacyGoogleAccount(accountId)) {
    safeLocalStorageRemove(baseKey, label, source);
  }
}

export function removeScopedValue(
  baseKey: string,
  accountId: string,
  label: string,
  source: string = "useDrive",
): void {
  safeLocalStorageRemove(accountKey(baseKey, accountId), label, source);
  if (isLegacyGoogleAccount(accountId)) {
    safeLocalStorageRemove(baseKey, label, source);
  }
}
