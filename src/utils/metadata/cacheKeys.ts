import { METADATA_KEY_PREFIX } from "./constants";
import { getActiveAccountId } from "../activeAccount";

// Account-scoped primary key for a metadataCache row (schema: `key` is the
// table's primary key). Before this module every row was keyed `metadata_<id>`
// — globally, with no owner — so user A's parsed title/cover for a file was
// served to user B on the same device (the metadata table carries no
// userEmail column, unlike every other per-user table that moved to
// [userEmail+id] in schema v7/v10).
//
// The separator is `_`, so an email whose local-part itself contains `_`
// (e.g. `john_doe@x.com`) must NEVER be re-parsed by splitting the key.
// Readers always rebuild the SAME prefix with metadataRowPrefix() and take
// `key.slice(prefix.length)` — a prefix is unambiguous because it is known
// ahead of time, a naive split is not.
//
// Deliberately import-light (`./constants` + `../storageKeys` only): the
// search engine and its worker import these helpers, so pulling `./cache`
// (IndexedDB + errorLog) into the worker realm would drag the whole DB layer
// along.
export function metadataRowKeyFor(userEmail: string, fileId: string): string {
  return `${METADATA_KEY_PREFIX}${userEmail}_${fileId}`;
}

/**
 * Row key for the CURRENT active library account (Google email or
 * `telegram:<id>`, falling back to the stored Google email, then "default").
 *
 * Worker realms have no localStorage: getActiveAccountId() resolves to
 * DEFAULT_USER_EMAIL there, which is why the worker paths take the owner
 * explicitly (metadataRowKeyFor / metadataRowPrefix) instead of calling this.
 */
export function metadataRowKey(fileId: string): string {
  return metadataRowKeyFor(getActiveAccountId(), fileId);
}

/**
 * Every row key belonging to `userEmail`, for prefix scans
 * (`where(":id").startsWith(...)` / `key.startsWith(...)`).
 */
export function metadataRowPrefix(userEmail: string): string {
  return `${METADATA_KEY_PREFIX}${userEmail}_`;
}
