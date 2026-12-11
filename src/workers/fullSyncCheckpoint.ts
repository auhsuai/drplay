// Durable, account-scoped checkpoint for the chunked full sync.
//
// The full sync walks the library as three independent `files.list` chains
// (folders / audio / video — see getMediaListChains in utils/audioQuery). Each
// chain pages on its own, so the pass can be stopped after any page and picked
// up later instead of restarting the whole library from token 0.
//
// Everything lives in the existing `syncState` key/value table — no schema
// change:
//   fullSyncCheckpoint      -> FullSyncCheckpointMeta (which pass, which account)
//   fullSyncChain:<chainId> -> FullSyncChainCheckpoint (cursor + counters)
//
// A page is only checkpointed AFTER its rows were upserted (bulkPut on the
// [userEmail+id] primary key is idempotent), so a crash between "rows written"
// and "checkpoint written" replays at most one page — never loses one. The meta
// + chain double-check keeps that safe: chain records carry the passId, so a
// chain state left behind by an older pass can never be resumed by a newer one,
// and a checkpoint written for another signed-in account is discarded rather
// than applied to the wrong library.
//
// Values read back from Dexie are `unknown` and are validated field by field
// (AGENTS.md Luật 4): a corrupt or future-version record degrades to "no
// checkpoint", it never throws into the sync loop. Read failures are logged
// (kind/phase/bool only — never the token value) and treated as "no
// checkpoint"; write failures PROPAGATE so the caller can decide whether the
// pass may continue without a checkpoint.

import { db, type SyncState } from "../db/db";
import { logWorkerError } from "./workerError";

export const FULL_SYNC_CHECKPOINT_VERSION = 1;

/** syncState key holding the pass meta record (single row per account). */
export const FULL_SYNC_META_KEY = "fullSyncCheckpoint";

/**
 * Upper bound for the ids persisted per chain. The unclassifiable-id set exists
 * to protect folders from the post-sync cleanup sweep; an absurdly large set
 * means something else is wrong, and unbounded growth would bloat every
 * checkpoint write. Past the cap the ids stop being stored and `idsTruncated`
 * records that the set is incomplete.
 */
export const MAX_PERSISTED_UNCLASSIFIABLE_IDS = 2000;

/** syncState key prefix of one chain's cursor (see fullSyncChainKey). */
const CHAIN_KEY_PREFIX = "fullSyncChain:";

const LOG_MODULE = "proSync/full-sync-checkpoint";
const LOG_KIND = "checkpoint";

// Log phase labels — deliberately value-free: no passId, owner email, Drive
// token or page token ever reaches the log line.
const PHASE_READ_META = "read-meta";
const PHASE_READ_CHAINS = "read-chains";
const PHASE_CLEAR = "clear";
const PHASE_OWNER_MISMATCH = "owner-mismatch";

export function fullSyncChainKey(chainId: string): string {
  return `${CHAIN_KEY_PREFIX}${chainId}`;
}

/** Identity of the whole full-sync pass the persisted cursors belong to. */
export interface FullSyncCheckpointMeta {
  version: 1;
  passId: string;
  ownerEmail: string;
  /** Drive `startPageToken` the pass began from (needed to save it on success). */
  startToken: string;
}

/** Cursor of one listing chain. */
export interface FullSyncChainCheckpoint {
  version: 1;
  passId: string;
  /** Next Drive page token; `""` means this chain is finished. */
  pageToken: string;
  pagesWritten: number;
  filesWritten: number;
  unclassifiableIds: string[];
  /** True once the id set exceeded MAX_PERSISTED_UNCLASSIFIABLE_IDS. */
  idsTruncated: boolean;
}

/**
 * A pass id only has to be unique between concurrent runs of one account. No
 * cryptographic property is needed: the timestamp orders passes, the random
 * suffix separates two passes that started in the same millisecond.
 */
export function createPassId(): string {
  return `${Date.now().toString()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function newChainCheckpoint(passId: string): FullSyncChainCheckpoint {
  return {
    version: FULL_SYNC_CHECKPOINT_VERSION,
    passId,
    pageToken: "",
    pagesWritten: 0,
    filesWritten: 0,
    unclassifiableIds: [],
    idsTruncated: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Drive counters are non-negative integers. Fractional/negative/NaN values mean
// the record was not written by this module, so the whole record is rejected.
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isVersionedRecord(
  value: unknown,
): value is Record<string, unknown> & { version: 1 } {
  return isRecord(value) && value.version === FULL_SYNC_CHECKPOINT_VERSION;
}

function parseMeta(value: unknown): FullSyncCheckpointMeta | null {
  if (!isVersionedRecord(value)) return null;
  const { passId, ownerEmail, startToken } = value;
  if (!isNonEmptyString(passId)) return null;
  if (!isNonEmptyString(ownerEmail)) return null;
  if (typeof startToken !== "string") return null;
  return {
    version: FULL_SYNC_CHECKPOINT_VERSION,
    passId,
    ownerEmail,
    startToken,
  };
}

// Only non-empty strings survive: ids are Drive file ids, so a blank entry is
// noise from a corrupt record rather than a real id to protect.
function toIdList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const entry of value) {
    if (isNonEmptyString(entry)) ids.push(entry);
  }
  return ids;
}

function parseChain(
  value: unknown,
  passId: string,
): FullSyncChainCheckpoint | null {
  if (!isVersionedRecord(value)) return null;
  const { passId: recordPassId, pageToken, pagesWritten, filesWritten } = value;
  // A cursor from another pass would resume at the wrong page of a different
  // query — reject instead of guessing.
  if (recordPassId !== passId) return null;
  if (typeof pageToken !== "string") return null;
  if (!isNonNegativeInteger(pagesWritten)) return null;
  if (!isNonNegativeInteger(filesWritten)) return null;
  if (typeof value.idsTruncated !== "boolean") return null;
  const unclassifiableIds = toIdList(value.unclassifiableIds);
  if (unclassifiableIds === null) return null;
  return {
    version: FULL_SYNC_CHECKPOINT_VERSION,
    passId,
    pageToken,
    pagesWritten,
    filesWritten,
    unclassifiableIds,
    idsTruncated: value.idsTruncated,
  };
}

function logCheckpointFailure(phase: string, err: unknown): void {
  logWorkerError(LOG_MODULE, { kind: LOG_KIND, phase }, err, "warn");
}

// Reads one syncState value. Any Dexie failure degrades to `undefined` ("no
// checkpoint") after a value-free warn; the sync then simply restarts the pass.
async function readSyncStateValue(
  key: string,
  phase: string,
): Promise<unknown> {
  try {
    const row = await db.syncState.get(key);
    return row?.value;
  } catch (err) {
    logCheckpointFailure(phase, err);
    return undefined;
  }
}

/**
 * Reads the pass meta. Returns null when there is none, when the record is
 * corrupt/from an unknown version, or when it belongs to another account — in
 * that last case the stale meta AND chain keys are best-effort deleted first so
 * the new account starts from a clean pass.
 */
export async function readCheckpointMeta(
  ownerEmail: string,
): Promise<FullSyncCheckpointMeta | null> {
  const meta = parseMeta(
    await readSyncStateValue(FULL_SYNC_META_KEY, PHASE_READ_META),
  );
  if (!meta) return null;
  if (meta.ownerEmail === ownerEmail) return meta;

  // Logged without either email (PII) — only that a mismatch happened.
  logWorkerError(
    LOG_MODULE,
    { kind: LOG_KIND, phase: PHASE_OWNER_MISMATCH },
    new Error("discarding a full-sync checkpoint owned by another account"),
    "warn",
  );
  await clearFullSyncCheckpoint();
  return null;
}

export async function writeCheckpointMeta(
  meta: FullSyncCheckpointMeta,
): Promise<void> {
  // Errors propagate: the caller decides whether a pass may proceed unchecked.
  await db.syncState.put({ key: FULL_SYNC_META_KEY, value: meta });
}

/**
 * Reads the chain cursors of EXACTLY `passId`. Records of another pass, of
 * another version, or structurally invalid ones are dropped; a read failure
 * yields an empty map (every chain then starts from its first page) plus a warn.
 */
export async function readChainCheckpoints(
  passId: string,
  chainIds: readonly string[],
): Promise<Map<string, FullSyncChainCheckpoint>> {
  const states = new Map<string, FullSyncChainCheckpoint>();
  let rows: readonly (SyncState | undefined)[];
  try {
    rows = await db.syncState.bulkGet([...chainIds.map(fullSyncChainKey)]);
  } catch (err) {
    logCheckpointFailure(PHASE_READ_CHAINS, err);
    return states;
  }

  for (const [index, row] of rows.entries()) {
    const chainId = chainIds[index];
    if (!chainId) continue;
    const state = parseChain(row?.value, passId);
    if (state) states.set(chainId, state);
  }
  return states;
}

export async function writeChainCheckpoint(
  chainId: string,
  state: FullSyncChainCheckpoint,
): Promise<void> {
  // Errors propagate — same contract as writeCheckpointMeta.
  await db.syncState.put({ key: fullSyncChainKey(chainId), value: state });
}

/**
 * Removes the pass meta and every chain cursor. Best-effort by design: a failed
 * cleanup logs a warn but must never break logout/account switching or a
 * restart, since the passId check already stops a stale record from resuming.
 * Other syncState rows (notably `startPageToken`) are untouched.
 */
export async function clearFullSyncCheckpoint(): Promise<void> {
  try {
    const keys = await db.syncState.toCollection().primaryKeys();
    const chainKeys = keys.filter((key) => key.startsWith(CHAIN_KEY_PREFIX));
    await db.syncState.bulkDelete([FULL_SYNC_META_KEY, ...chainKeys]);
  } catch (err) {
    logCheckpointFailure(PHASE_CLEAR, err);
  }
}

/**
 * Returns a NEW state with `ids` appended in input order, skipping blanks and
 * ids already present, capped at MAX_PERSISTED_UNCLASSIFIABLE_IDS. `idsTruncated`
 * is sticky: once the cap dropped an id it stays true (the persisted set is an
 * incomplete protection list from then on). Pure — the input is never mutated.
 */
export function appendUnclassifiableIds(
  state: FullSyncChainCheckpoint,
  ids: readonly string[],
): FullSyncChainCheckpoint {
  const merged = [...state.unclassifiableIds];
  const seen = new Set(merged);
  let idsTruncated = state.idsTruncated;

  for (const id of ids) {
    if (!isNonEmptyString(id) || seen.has(id)) continue;
    if (merged.length >= MAX_PERSISTED_UNCLASSIFIABLE_IDS) {
      idsTruncated = true;
      break;
    }
    merged.push(id);
    seen.add(id);
  }

  return { ...state, unclassifiableIds: merged, idsTruncated };
}
