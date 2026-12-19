/**
 * Skip-segment synchronisation: the segment document <-> Drive bridge.
 *
 * The segments live inside the SHARED `drplay_config.json` document under
 * `skipSegments`. Nothing here writes that document directly — every write goes
 * through `updateAppConfig`, which is the only module that may touch it (see
 * its header for why a blind whole-document save destroys the other feature).
 *
 * ── The document ─────────────────────────────────────────────────────────────
 * `{ v, updatedAt, segments }`. `v` is a shape version, not a row count: a
 * document written by an unknown version is treated as EMPTY (with a warn)
 * rather than half-parsed, because guessing a shape silently corrupts intent.
 *
 * ── Merge rules (last-writer-wins on `updatedAt`, per row `id`) ──────────────
 * | local | remote | outcome                                            |
 * |-------|--------|----------------------------------------------------|
 * | yes   | no     | push to remote                                      |
 * | no    | yes    | write locally                                       |
 * | yes   | yes    | higher `updatedAt` wins; TIE → remote, and since a  |
 * |       |        | tie means one edit observed twice, neither side is  |
 * |       |        | rewritten (write locally only if it actually       |
 * |       |        | differs, so a converged pair stays a no-op)          |
 * | …tombstone on either side with the higher `updatedAt` wins, so a delete  |
 * | propagates and a stale copy can never resurrect the segment.             |
 *
 * ── Tombstones ─────────────────────────────────────────────────────────────
 * A hard delete leaves nothing to send, so removal is a tombstone row
 * (`deleted: true`) that must REACH the other device. Pruning is therefore
 * applied to the pushed set ONLY, and only to tombstones the remote document
 * already carries: dropping a local tombstone the other device has never seen
 * is exactly what resurrects the segment on its next push.
 *
 * Nothing here throws: every failure is classified and logged with
 * `source: "skipSegments/sync"`, and the LOCAL store stays authoritative.
 */

import { db } from "../../db/db";
import type { SkipSegmentRow } from "../../db/db";
import { captureError } from "../errorLog";
import { getAppConfig } from "../driveApi";
import { updateAppConfig } from "../appConfigDoc";
import type { AppConfigDoc } from "../appConfigDoc";
import { getActiveAccountId } from "../activeAccount";
import { isTelegramAccountId } from "../accountIds";
import { DEFAULT_USER_EMAIL } from "../storageKeys";
import {
  SKIP_SEGMENTS_CHANGED_EVENT,
  listAllSegmentsForSync,
} from "./repository";
import { SKIP_CATEGORIES } from "./types";
import type { SkipCategory, SkipSegment, SkipSegmentScope } from "./types";

const SOURCE = "skipSegments/sync";

/** Key this feature owns inside the shared config document. */
export const SKIP_SEGMENTS_DOC_FIELD = "skipSegments";

/** Shape version of the segment document. Bump when the row shape changes. */
export const SEGMENT_DOC_VERSION = 1;

/**
 * How long a tombstone keeps being advertised after its deletion.
 *
 * 30 days is far longer than any device stays offline in practice, so the other
 * device has almost certainly pulled the deletion long before the tombstone is
 * dropped; keeping it forever would grow the document without bound.
 */
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface SegmentDoc {
  v: number;
  updatedAt: number;
  /** Tombstones included: a delete must reach the other device. */
  segments: SkipSegment[];
}

/** Name + message only: never a document, a token, a title or an id. */
function classifyError(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * The account this session may sync for, or null.
 *
 * Mirrors `repository`'s guard: `USER_EMAIL_KEY` only lands AFTER the
 * best-effort userinfo fetch, so a sync in that window would write rows into
 * the shared `"default"` bucket — the cross-account leak the per-user indexes
 * exist to prevent.
 */
function resolveSyncOwnerEmail(): string | null {
  const accountId = getActiveAccountId();
  if (
    !accountId ||
    accountId === DEFAULT_USER_EMAIL ||
    // Segments sync lives in the Google Drive config doc; Telegram-active
    // libraries stay local and never push/pull under Google's document.
    isTelegramAccountId(accountId)
  ) {
    return null;
  }
  return accountId;
}

/** Pure: build the document body from local rows. */
export function buildSegmentDoc(
  segments: readonly SkipSegment[],
  now: number,
): SegmentDoc {
  // Deep-copies each row so the document can never alias a live store object
  // (a later in-place edit would silently rewrite what we believe we sent).
  return {
    v: SEGMENT_DOC_VERSION,
    updatedAt: now,
    segments: segments.map((segment) => ({
      ...segment,
      scope: { ...segment.scope },
    })),
  };
}

/** True when two rows carry the same intent, ignoring key order. */
function sameSegment(a: SkipSegment, b: SkipSegment): boolean {
  return (
    a.id === b.id &&
    a.start === b.start &&
    a.end === b.end &&
    a.category === b.category &&
    a.label === b.label &&
    a.enabled === b.enabled &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deleted === b.deleted &&
    a.scope.kind === b.scope.kind &&
    (a.scope.kind === "file" && b.scope.kind === "file"
      ? a.scope.trackId === b.scope.trackId
      : a.scope.kind === "folder" && b.scope.kind === "folder"
        ? a.scope.folderId === b.scope.folderId
        : false)
  );
}

/** Index rows by id; the first row wins, so a duplicated id stays stable. */
function indexById(segments: readonly SkipSegment[]): Map<string, SkipSegment> {
  const byId = new Map<string, SkipSegment>();
  for (const segment of segments) {
    if (!byId.has(segment.id)) byId.set(segment.id, segment);
  }
  return byId;
}

/**
 * Pure: merge remote rows into local intent.
 *
 * See the merge table in the module header. Both returned lists are DISJOINT
 * and only contain rows the receiving side does not already hold, so callers
 * can talk to Drive unconditionally without producing pointless writes.
 */
export function mergeSegmentDocs(
  local: readonly SkipSegment[],
  remote: readonly SkipSegment[],
): { toWriteLocally: SkipSegment[]; toPushRemotely: SkipSegment[] } {
  const localById = indexById(local);
  const remoteById = indexById(remote);
  const toWriteLocally: SkipSegment[] = [];
  const toPushRemotely: SkipSegment[] = [];

  for (const localRow of localById.values()) {
    const remoteRow = remoteById.get(localRow.id);
    if (remoteRow === undefined) {
      // Unknown to the remote device: our copy is the only one.
      toPushRemotely.push(localRow);
      continue;
    }
    if (localRow.updatedAt > remoteRow.updatedAt) {
      // We hold the newer revision (this includes "we deleted it later", which
      // is what makes a tombstone travel instead of being resurrected).
      toPushRemotely.push(localRow);
    } else if (localRow.updatedAt < remoteRow.updatedAt) {
      // The remote holds the newer revision; adopt it.
      if (!sameSegment(localRow, remoteRow)) toWriteLocally.push(remoteRow);
    } else if (!sameSegment(localRow, remoteRow)) {
      // A tie means both sides derived the same edit, so this only triggers on
      // genuinely different rows sharing a millisecond. The remote wins (never
      // a pointless echo push), but the divergent local content is replaced.
      toWriteLocally.push(remoteRow);
    }
  }

  for (const remoteRow of remoteById.values()) {
    // Rows only the remote device knows about.
    if (!localById.has(remoteRow.id)) toWriteLocally.push(remoteRow);
  }

  return { toWriteLocally, toPushRemotely };
}

/**
 * Throw away tombstones that are old enough and already pushed: returns the
 * rows to KEEP. Live rows are always kept — only `deleted` rows can expire.
 *
 * The caller decides what "already pushed" means (`pushSegments` only passes
 * tombstones the remote document already carries); this function is the pure,
 * testable age rule.
 */
export function pruneTombstones(
  segments: readonly SkipSegment[],
  now: number,
  maxAgeMs: number,
): SkipSegment[] {
  return segments.filter((segment) => {
    if (segment.deleted !== true) return true;
    const age = now - segment.updatedAt;
    // A tombstone from the FUTURE (clock skew between devices) is never
    // expired: a negative age must not count as "old enough".
    if (age < 0) return true;
    return age <= maxAgeMs;
  });
}

/** The ids dropped by `pruneTombstones` — the complement of its survivors. */
function expiredTombstoneIds(
  candidates: readonly SkipSegment[],
  now: number,
): Set<string> {
  const kept = new Set(
    pruneTombstones(candidates, now, TOMBSTONE_MAX_AGE_MS).map(
      (segment) => segment.id,
    ),
  );
  const dropped = new Set<string>();
  for (const segment of candidates) {
    if (!kept.has(segment.id)) dropped.add(segment.id);
  }
  return dropped;
}

// ─── Remote payload shape checks ────────────────────────────────────────────

const SKIP_CATEGORY_SET: ReadonlySet<string> = new Set(SKIP_CATEGORIES);

function isSkipCategory(value: string): value is SkipCategory {
  return SKIP_CATEGORY_SET.has(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A remote scope, or null when the shape cannot name one legal scope. */
function parseRemoteScope(value: unknown): SkipSegmentScope | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, trackId, folderId } = value as {
    kind?: unknown;
    trackId?: unknown;
    folderId?: unknown;
  };
  if (kind === "file") {
    if (typeof trackId !== "string" || trackId === "") return null;
    return { kind: "file", trackId };
  }
  if (kind === "folder") {
    if (typeof folderId !== "string" || folderId === "") return null;
    return { kind: "folder", folderId };
  }
  return null;
}

/**
 * One remote row of a forced-fresh array, or null when it fails a shape or
 * category check. An unknown `category` is dropped rather than defaulted (the
 * local reader defaults to "other" for a stored row, but a remote payload is
 * untrusted input whose category also drives the skip decisions).
 */
function parseRemoteSegment(value: unknown): SkipSegment | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const { id, start, end, category, label, enabled, createdAt, updatedAt } =
    row;

  if (typeof id !== "string" || id === "") return null;
  const scope = parseRemoteScope(row.scope);
  if (scope === null) return null;
  if (!isFiniteNumber(start) || !isFiniteNumber(end)) return null;
  if (start < 0 || end <= start) return null;
  if (typeof category !== "string" || !isSkipCategory(category)) return null;
  if (label !== undefined && typeof label !== "string") return null;
  if (typeof enabled !== "boolean") return null;
  if (!isFiniteNumber(createdAt) || !isFiniteNumber(updatedAt)) return null;
  if (row.deleted !== undefined && typeof row.deleted !== "boolean") {
    return null;
  }

  return {
    id,
    scope,
    start,
    end,
    category,
    label,
    enabled,
    createdAt,
    updatedAt,
    deleted: row.deleted,
  };
}

/**
 * Parse the `skipSegments` field of the shared document.
 *
 * Returns `[]` for a missing field (a config written before this feature
 * existed) — that is not a fault. A wrong/missing `v` or a non-array
 * `segments` is a FUTURE/foreign shape: it is reported once and treated as
 * empty instead of being guessed at. Individual bad rows are dropped with an
 * aggregated count only (a per-row log would flood the error log on one bad
 * document).
 */
export function parseSegmentDocField(
  field: unknown,
  onWarn?: (message: string) => void,
): SkipSegment[] {
  if (field === undefined) return [];
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    onWarn?.("remote-doc-malformed: skipSegments is not an object");
    return [];
  }

  const doc = field as { v?: unknown; segments?: unknown };
  if (doc.v !== SEGMENT_DOC_VERSION) {
    onWarn?.(
      `remote-doc-version-unsupported: ${String(doc.v)} !== ${String(SEGMENT_DOC_VERSION)}`,
    );
    return [];
  }
  if (!Array.isArray(doc.segments)) {
    onWarn?.("remote-doc-malformed: segments is not an array");
    return [];
  }

  const segments: SkipSegment[] = [];
  let dropped = 0;
  for (const entry of doc.segments) {
    const segment = parseRemoteSegment(entry);
    if (segment === null) dropped++;
    else segments.push(segment);
  }
  if (dropped > 0) {
    onWarn?.(`remote-doc-rows-dropped (count=${String(dropped)})`);
  }
  return segments;
}

// ─── Row conversion ─────────────────────────────────────────────────────────

/**
 * Domain -> Dexie row, duplicated from `repository.ts` because that module
 * deliberately keeps both directions of the translation private (the union
 * type and the flat indexed columns must not leak). Only `pullSegments` needs
 * to write rows directly (it applies a whole merged batch), so this is the ONE
 * duplicated direction, kept adjacent to its only caller.
 */
function toRow(segment: SkipSegment, ownerEmail: string): SkipSegmentRow {
  const { scope } = segment;
  const scopeColumns =
    scope.kind === "file"
      ? {
          scopeKind: "file" as const,
          trackId: scope.trackId,
          folderId: undefined,
        }
      : {
          scopeKind: "folder" as const,
          trackId: undefined,
          folderId: scope.folderId,
        };
  return {
    id: segment.id,
    userEmail: ownerEmail,
    ...scopeColumns,
    start: segment.start,
    end: segment.end,
    category: segment.category,
    label: segment.label,
    enabled: segment.enabled,
    createdAt: segment.createdAt,
    updatedAt: segment.updatedAt,
    deleted: segment.deleted,
  };
}

// ─── Drive operations ───────────────────────────────────────────────────────

/** Warn through the error log (never inline, never with row content). */
async function warn(message: string): Promise<void> {
  await captureError({ level: "warn", source: SOURCE, message });
}

/** Numeric index bounds covering every row of an account (`±Infinity` keys). */
const MIN_UPDATED_AT = -Infinity;
const MAX_UPDATED_AT = Infinity;

/**
 * The local rows to publish, or null when the local read cannot be trusted.
 *
 * `listAllSegmentsForSync` degrades a FAILED read to `[]` by design (the player
 * path must survive a broken DB). Publishing that empty list would erase every
 * segment on the other device, so an empty result is cross-checked against the
 * row count: rows present + nothing parsed means the read degraded, and the
 * push is refused instead of destroying remote data. A count query that throws
 * is refused by the caller's error path for the same reason.
 */
async function readLocalForPush(
  ownerEmail: string,
): Promise<SkipSegment[] | null> {
  const rowCount = await db.skipSegments
    .where("[userEmail+updatedAt]")
    .between([ownerEmail, MIN_UPDATED_AT], [ownerEmail, MAX_UPDATED_AT])
    .count();
  const segments = await listAllSegmentsForSync();
  if (segments.length === 0 && rowCount > 0) {
    await warn("push-skipped-local-read-degraded");
    return null;
  }
  return segments;
}

/**
 * Publish the local segment rows (tombstones included) into the shared config
 * document.
 *
 * The merge happens INSIDE the update callback, which receives the document that
 * is actually on Drive right now. Two things need it:
 *
 *  - The tombstone rule: "already pushed" is evidence only the remote document
 *    can supply, so a tombstone may only be pruned once the remote carries it.
 *  - The row merge: a push must not replace rows ANOTHER device added since our
 *    last pull. Publishing the local list alone would be the same clobbering
 *    bug as a whole-document write, one level down, so the rows are merged with
 *    the same last-writer-wins rule a pull uses and the result is written.
 *
 * @returns true when Drive confirmed the write. Failures are logged, not thrown.
 */
export async function pushSegments(
  token: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const ownerEmail = resolveSyncOwnerEmail();
    if (ownerEmail === null) {
      await warn("push-skipped-no-account");
      return false;
    }

    const local = await readLocalForPush(ownerEmail);
    if (local === null) return false;
    const now = Date.now();

    const outcome = await updateAppConfig(
      token,
      (current: AppConfigDoc): AppConfigDoc => {
        const remote = parseSegmentDocField(current[SKIP_SEGMENTS_DOC_FIELD]);
        const remoteIds = new Set(remote.map((segment) => segment.id));

        // Only tombstones the remote already holds are eligible to expire.
        const alreadyPushed = local.filter(
          (segment) => segment.deleted === true && remoteIds.has(segment.id),
        );
        const expired = expiredTombstoneIds(alreadyPushed, now);
        const kept =
          expired.size === 0
            ? local
            : local.filter((segment) => !expired.has(segment.id));
        // A pruned tombstone must not come back through the union below: it was
        // dropped from `kept` precisely because the remote already carried it.
        const remoteSurvivors =
          expired.size === 0
            ? remote
            : remote.filter((segment) => !expired.has(segment.id));

        // Union of both sides, each id resolved by the last-writer-wins rule.
        // `toWriteLocally` holds exactly the remote revisions that beat ours
        // (or that we do not have at all); seeding with `kept` first means a
        // local row that won is never displaced, and a remote-only row is
        // adopted into the document instead of being dropped.
        const { toWriteLocally } = mergeSegmentDocs(kept, remoteSurvivors);
        const byId = new Map<string, SkipSegment>();
        for (const segment of kept) byId.set(segment.id, segment);
        for (const segment of toWriteLocally) byId.set(segment.id, segment);

        return {
          ...current,
          [SKIP_SEGMENTS_DOC_FIELD]: buildSegmentDoc([...byId.values()], now),
        };
      },
      signal,
    );

    if (!outcome.ok) {
      await warn(`push-failed: ${outcome.reason}`);
      return false;
    }
    return true;
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `push-crashed: ${classifyError(err)}`,
    });
    return false;
  }
}

/**
 * Pull the remote segment document and write the rows this device is missing.
 *
 * A confirmed `missing` config is a first run (nothing to pull); a `failed`
 * read means the remote state is unknown, so nothing is applied. Rows the
 * local store holds a newer revision of are left untouched — the merge decides,
 * never the network.
 *
 * @returns true when the pull completed (including "nothing to do").
 */
export async function pullSegments(
  token: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const ownerEmail = resolveSyncOwnerEmail();
    if (ownerEmail === null) {
      await warn("pull-skipped-no-account");
      return false;
    }

    const read = await getAppConfig(token, signal);
    if (read.status === "failed") {
      await warn(`pull-read-failed: ${read.reason}`);
      return false;
    }
    if (read.status === "missing") return true;

    const remote = parseSegmentDocField(
      read.config[SKIP_SEGMENTS_DOC_FIELD],
      (message) => {
        void warn(message);
      },
    );
    if (remote.length === 0) return true;

    const local = await listAllSegmentsForSync();
    const { toWriteLocally } = mergeSegmentDocs(local, remote);
    if (toWriteLocally.length === 0) return true;

    // A single bulk write: the pull is one logical change, and the event below
    // is what wakes the UI.
    await db.skipSegments.bulkPut(
      toWriteLocally.map((segment) => toRow(segment, ownerEmail)),
    );
    window.dispatchEvent(new CustomEvent(SKIP_SEGMENTS_CHANGED_EVENT));
    return true;
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `pull-crashed: ${classifyError(err)}`,
    });
    return false;
  }
}
