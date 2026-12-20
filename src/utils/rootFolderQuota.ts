import { parseRootFolders } from "./rootFolders";
import { isLegacyGoogleAccount } from "./accountScopedStorage";
import {
  ROOT_FOLDERS_KEY,
  accountRootFoldersKey,
  safeLocalStorageGet,
} from "./storageKeys";
import { captureError } from "./errorLog";

const ROOT_FOLDERS_KEY_PREFIX = `${ROOT_FOLDERS_KEY}::`;
const QUOTA_SOURCE = "rootFolderQuota";

function errorName(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

function countStoredRootList(raw: string): number {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: QUOTA_SOURCE,
      message: `root-folders-quota-parse-failed:${errorName(err)}`,
    });
    return 0;
  }
  const parsed = parseRootFolders(value);
  if (parsed !== null) return parsed.length;
  // Malformed/oversized list: count raw array entries so it cannot silently
  // free quota for another account.
  return Array.isArray(value) ? value.length : 0;
}

// Sum of root folders stored for every OTHER account on this device (scoped
// keys `drplay_root_folders::<accountId>` plus the bare default-sentinel key),
// excluding the active account whose list is being edited/committed. For a
// real Google account the bare key is its own legacy alias (readScopedValue
// migrates it once), so it is excluded too. Shared and Telegram roots live
// inside their account's root list, so they are already counted. Cloud-only
// accounts with no local list are not visible.
export function countOtherAccountsRootFolders(activeAccountId: string): number {
  const activeKey = accountRootFoldersKey(activeAccountId);
  const excludeBareLegacy =
    activeKey !== ROOT_FOLDERS_KEY && isLegacyGoogleAccount(activeAccountId);
  let keys: string[];
  try {
    keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== null) keys.push(key);
    }
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: QUOTA_SOURCE,
      message: `root-folders-quota-scan-failed:${errorName(err)}`,
    });
    return 0;
  }
  let total = 0;
  for (const key of keys) {
    if (key !== ROOT_FOLDERS_KEY && !key.startsWith(ROOT_FOLDERS_KEY_PREFIX)) {
      continue;
    }
    if (key === activeKey) continue;
    if (excludeBareLegacy && key === ROOT_FOLDERS_KEY) continue;
    const raw = safeLocalStorageGet(
      key,
      "root-folders-quota-read",
      QUOTA_SOURCE,
    );
    if (raw !== null) total += countStoredRootList(raw);
  }
  return total;
}
