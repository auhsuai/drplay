/**
 * Persistence for the "skip segments" feature: the ONLY module that knows how a
 * segment looks as a Dexie row.
 *
 * WHY the mapping lives here and nowhere else: the domain type
 * (`SkipSegment.scope`) is a discriminated union, while the stored row is flat
 * because Dexie can only index real property paths (see `SkipSegmentRow` in
 * `db.ts`). Keeping both directions of that translation in one file means the
 * asymmetry can never leak into the UI, the player or the sync layer — they all
 * see the union, and a future schema change is a change to this file only.
 *
 * Every function degrades instead of throwing. Persistence sits on the
 * playback path (`resolveSegmentsForTrack` runs on each track load), so a broken
 * IndexedDB must cost the feature, not the audio: reads fall back to empty,
 * writes report `{ ok: false }`, and each failure is logged once with a
 * classified message. Ids, titles and emails are never logged.
 */

import { db } from "../../db/db";
import type { SkipSegmentRow } from "../../db/db";
import { captureError } from "../errorLog";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "../storageKeys";
import { resolveFolderChain } from "./folderChain";
import {
  applyChapterPrecedence,
  resolveLayeredSegments,
  sortSegments,
  validateSegmentCandidate,
} from "./logic";
import type { ChapterSuppression, SegmentValidationReason } from "./logic";
import { SKIP_CATEGORIES } from "./types";
import type {
  ActiveSkipSegment,
  SkipCategory,
  SkipSegment,
  SkipSegmentScope,
} from "./types";

const SOURCE = "skipSegments/repository";

/**
 * Fired after every successful mutation. The UI/store phase subscribes to it,
 * so "the editor saved a row" and "the seek rail must repaint" stay decoupled —
 * same contract as `favorites.ts` / `playlists.ts`.
 */
export const SKIP_SEGMENTS_CHANGED_EVENT = "skip-segments-changed";

export interface SkipSegmentInput {
  scope: SkipSegmentScope;
  start: number;
  end: number;
  category: SkipCategory;
  label?: string | undefined;
  /** Defaults to true: a segment the user just drew is meant to be active. */
  enabled?: boolean | undefined;
}

export type SaveSegmentResult =
  | { ok: true; segment: SkipSegment }
  | {
      ok: false;
      reason: SegmentValidationReason | "no-account" | "persistence";
    };

export interface TrackSkipResolution {
  active: ActiveSkipSegment[];
  /** Live segments stored against the file itself. */
  fileSegmentCount: number;
  /** Ancestor levels that actually contributed at least one row. */
  folderLevelCount: number;
  /**
   * Segments dropped because the file's own embedded chapters cover them.
   *
   * Reported rather than silently dropped so the player can say so once and the
   * editor can badge the row. The ROWS ARE UNTOUCHED: this is a view-time
   * decision (see `logic.applyChapterPrecedence`), never a write.
   */
  chapterSuppressed: ChapterSuppression[];
}

/**
 * Timing hazard shared with `favorites.ts` and `proSyncManager`: the
 * `USER_EMAIL_KEY` value only lands AFTER the best-effort userinfo fetch and is
 * cleared on logout, so reads/writes in that window would land in the shared
 * `"default"` bucket — the exact cross-account leak the per-user indexes exist
 * to prevent. Refuse the sentinel: reads return empty, writes are dropped.
 */
function resolveRealUserEmail(): string | null {
  const email = getCurrentUserEmail();
  if (!email || email === DEFAULT_USER_EMAIL) return null;
  return email;
}

/** Name + message only: no stack, no row payload, no ids, no email. */
function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

/**
 * Narrow a stored string to a known category.
 *
 * The stored value comes from a previous build or from Drive sync, so it may
 * name a category this build does not know. It must not throw and must not
 * produce an impossible `SkipCategory`: falling back to `"other"` keeps the row
 * usable and renderable (its range is still real) instead of dropping the user's
 * segment because the label is unrecognised.
 *
 * A `Set<string>` rather than `SKIP_CATEGORIES.includes(...)`: the members are
 * typed as `SkipCategory`, so `includes` would demand a pre-narrowed argument —
 * i.e. assume the answer it is asked to prove.
 */
const SKIP_CATEGORY_SET: ReadonlySet<string> = new Set(SKIP_CATEGORIES);

function isSkipCategory(value: string): value is SkipCategory {
  return SKIP_CATEGORY_SET.has(value);
}

/** The scope of a row, or null when the row contradicts its own `scopeKind`. */
function scopeOfRow(row: SkipSegmentRow): SkipSegmentScope | null {
  if (row.scopeKind === "file") {
    if (row.trackId === undefined) return null;
    return { kind: "file", trackId: row.trackId };
  }
  if (row.folderId === undefined) return null;
  return { kind: "folder", folderId: row.folderId };
}

/**
 * Row → domain. Returns null for a row whose id column disagrees with its
 * `scopeKind` (only reachable via a hand-edited/corrupt DB): such a row has no
 * legal `SkipSegmentScope`, and inventing one would attach segments to the wrong
 * file or folder.
 */
function toSegment(row: SkipSegmentRow): SkipSegment | null {
  const scope = scopeOfRow(row);
  if (scope === null) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: "read-skipped-malformed-scope",
    });
    return null;
  }

  let category: SkipCategory = "other";
  if (isSkipCategory(row.category)) {
    category = row.category;
  } else {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: "read-unknown-category",
    });
  }

  return {
    id: row.id,
    scope,
    start: row.start,
    end: row.end,
    category,
    label: row.label,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deleted: row.deleted,
  };
}

/** Domain → row. Exactly one of the two id columns is set, by construction. */
function toRow(segment: SkipSegment, ownerEmail: string): SkipSegmentRow {
  // Narrow once through the union so each branch reads its own id field without
  // a cast: the discriminant is what makes `trackId`/`folderId` accessible.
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

/** Map rows to domain values, dropping the malformed ones. */
function toSegments(rows: readonly SkipSegmentRow[]): SkipSegment[] {
  const segments: SkipSegment[] = [];
  for (const row of rows) {
    const segment = toSegment(row);
    if (segment !== null) segments.push(segment);
  }
  return segments;
}

/** Indexed read of the RAW rows of one scope for one account. */
async function readRowsForScope(
  ownerEmail: string,
  scope: SkipSegmentScope,
): Promise<SkipSegmentRow[]> {
  if (scope.kind === "file") {
    return await db.skipSegments
      .where("[userEmail+trackId]")
      .equals([ownerEmail, scope.trackId])
      .toArray();
  }
  return await db.skipSegments
    .where("[userEmail+folderId]")
    .equals([ownerEmail, scope.folderId])
    .toArray();
}

/** Notify listeners that stored segments changed. */
function notifyChanged(): void {
  window.dispatchEvent(new CustomEvent(SKIP_SEGMENTS_CHANGED_EVENT));
}

/**
 * Live segments of one scope (a single file, or a single folder), sorted.
 *
 * Tombstones are filtered in JS rather than by an index: `deleted` is not
 * indexed (it is a two-valued flag, worthless as an index key), and the scope
 * index has already narrowed the read to a handful of rows.
 */
export async function listSegmentsForScope(
  scope: SkipSegmentScope,
): Promise<SkipSegment[]> {
  const email = resolveRealUserEmail();
  if (email === null) return [];
  try {
    const rows = await readRowsForScope(email, scope);
    return sortSegments(
      toSegments(rows).filter((segment) => segment.deleted !== true),
    );
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `list-failed: ${classifyError(err)}`,
    });
    return [];
  }
}

/**
 * Open bounds for the `[userEmail+updatedAt]` range scan: IndexedDB accepts
 * `±Infinity` as numeric key bounds, so a single `between` covers every row of
 * the account regardless of its timestamp, with no table scan.
 */
const MIN_UPDATED_AT = -Infinity;
const MAX_UPDATED_AT = Infinity;

/**
 * Every row of the account INCLUDING tombstones — the sync layer's source of
 * truth. Tombstones must reach Drive, otherwise a segment deleted on this
 * device resurrects from the remote copy on the next pull.
 */
export async function listAllSegmentsForSync(): Promise<SkipSegment[]> {
  const email = resolveRealUserEmail();
  if (email === null) return [];
  try {
    // Per-user scoping via the [userEmail+updatedAt] index: it is the account's
    // complete row set (every row has an updatedAt) and needs no table scan.
    const rows = await db.skipSegments
      .where("[userEmail+updatedAt]")
      .between([email, MIN_UPDATED_AT], [email, MAX_UPDATED_AT])
      .toArray();
    return sortSegments(toSegments(rows));
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `list-sync-failed: ${classifyError(err)}`,
    });
    return [];
  }
}

/**
 * Create a new segment, or update one when `editingId` is given.
 *
 * Overlap is enforced WITHIN THE SAME SCOPE only. Two rows in one scope must not
 * overlap (the editor cannot draw or show them meaningfully), but a folder
 * segment may well overlap its parent's — resolving that cross-level conflict is
 * `logic.resolveLayeredSegments`' job, not the writer's: it must stay possible to
 * author a precise segment on a folder that refines a broad one higher up.
 *
 * There is no track duration at this layer, so the `beyond-duration` rule is
 * skipped (`undefined`); the editor knows the duration and validates against it
 * before calling. All other rules still apply, and a violation is returned
 * verbatim as `reason` so the editor can point at the exact field.
 */
export async function saveSegment(
  input: SkipSegmentInput,
  editingId?: string,
): Promise<SaveSegmentResult> {
  const email = resolveRealUserEmail();
  if (email === null) {
    await captureError({
      level: "warn",
      source: SOURCE,
      message: "save-skipped-no-email",
    });
    return { ok: false, reason: "no-account" };
  }

  try {
    const existingRows = await readRowsForScope(email, input.scope);
    const existing = toSegments(existingRows);

    // Re-editing a row must not collide with its own stored range. Dropping it
    // from the candidate list is equivalent to `hasOverlap(existing, candidate,
    // editingId)` — `validateSegmentCandidate` delegates its overlap rule to
    // that same helper — and keeps the single validation entry point.
    const competing =
      editingId === undefined
        ? existing
        : existing.filter((segment) => segment.id !== editingId);

    const validation = validateSegmentCandidate(
      { start: input.start, end: input.end },
      competing,
      undefined,
    );
    if (!validation.ok) return { ok: false, reason: validation.reason };

    const previous =
      editingId === undefined
        ? undefined
        : existing.find((segment) => segment.id === editingId);

    const now = Date.now();
    const segment: SkipSegment = {
      id: previous?.id ?? crypto.randomUUID(),
      scope: input.scope,
      start: input.start,
      end: input.end,
      category: input.category,
      label: input.label,
      enabled: input.enabled ?? true,
      // An edit is still the same row: its creation time is history the sync
      // layer uses for conflict resolution, so only `updatedAt` moves.
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };

    // put() (not add()) so a locally-generated id is idempotent on retry.
    await db.skipSegments.put(toRow(segment, email));
    notifyChanged();
    return { ok: true, segment };
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `save-failed: ${classifyError(err)}`,
    });
    return { ok: false, reason: "persistence" };
  }
}

/** The row with this id, provided it belongs to `ownerEmail`. */
async function readOwnedRow(
  id: string,
  ownerEmail: string,
): Promise<SkipSegment | null> {
  const row = await db.skipSegments.get(id);
  if (row === undefined || row.userEmail !== ownerEmail) return null;
  return toSegment(row);
}

/**
 * Turn a segment on or off. `false` when the row is gone or belongs to another
 * account (a stale row id from a previous session must not write across users).
 */
export async function setSegmentEnabled(
  id: string,
  enabled: boolean,
): Promise<boolean> {
  const email = resolveRealUserEmail();
  if (email === null) {
    await captureError({
      level: "warn",
      source: SOURCE,
      message: "toggle-skipped-no-email",
    });
    return false;
  }
  try {
    const segment = await readOwnedRow(id, email);
    if (segment === null) return false;
    await db.skipSegments.put(
      toRow({ ...segment, enabled, updatedAt: Date.now() }, email),
    );
    notifyChanged();
    return true;
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `toggle-failed: ${classifyError(err)}`,
    });
    return false;
  }
}

/**
 * Tombstone a segment instead of removing the row: the sync layer needs the
 * deletion to propagate, and a hard delete leaves nothing to send. `enabled` is
 * cleared too so a stale reader that ignores `deleted` cannot resurrect the
 * range as an active (or range-blocking, see A1) segment.
 */
export async function softDeleteSegment(id: string): Promise<boolean> {
  const email = resolveRealUserEmail();
  if (email === null) {
    await captureError({
      level: "warn",
      source: SOURCE,
      message: "delete-skipped-no-email",
    });
    return false;
  }
  try {
    const segment = await readOwnedRow(id, email);
    if (segment === null) return false;
    await db.skipSegments.put(
      toRow(
        { ...segment, deleted: true, enabled: false, updatedAt: Date.now() },
        email,
      ),
    );
    notifyChanged();
    return true;
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `delete-failed: ${classifyError(err)}`,
    });
    return false;
  }
}

/**
 * The segments the player should act on for one track: its own rows layered
 * over every ancestor folder's rows, nearest folder winning (A1 included), then
 * the file's embedded chapter metadata applied on top.
 *
 * The folder read is a single `anyOf` over the chain's keys, so its cost is the
 * number of ancestors — never a table scan. Levels are then rebuilt in chain
 * order because the resolver depends on "nearest first"; the index gives no
 * ordering guarantee.
 *
 * ## Why chapters are an INPUT here and not a second read
 *
 * The resolution is already the one place that knows the full layered picture,
 * so precedence (Part D: metadata outranks every user level) belongs here rather
 * than in the caller — otherwise the player would have to re-derive "which user
 * segment did a chapter beat" from the resolved list, i.e. the same logic twice.
 * The chapters come from the caller because reading them is asynchronous,
 * cacheable and decorative, while this function must stay a plain DB read: a
 * chapter failure must leave the user's segments working, which is what happens
 * when the caller passes an empty list.
 *
 * ## What comes back
 *
 * ONE list in `active`. A classified chapter is a skip candidate in its own
 * right (`source: "chapter"`), so a file whose chapters cover the whole track
 * skips without the user ever drawing a range. The caller must not merge a
 * second array into this one: two lists that the tick combines are two lists
 * that drift, and every guard added to one would have to be added to the other.
 *
 * Nothing here writes: a suppressed segment is CHANGED IN NO WAY.
 */
export async function resolveSegmentsForTrack(input: {
  trackId: string;
  parentId?: string | undefined;
  /** Classified chapters of this file; empty when unknown. */
  chapters?: readonly {
    title: string;
    start: number;
    end: number;
    kind: string | null;
  }[];
}): Promise<TrackSkipResolution> {
  const email = resolveRealUserEmail();
  if (email === null) {
    return emptyResolution();
  }

  try {
    const fileRows = await db.skipSegments
      .where("[userEmail+trackId]")
      .equals([email, input.trackId])
      .toArray();
    const fileSegments = toSegments(fileRows);

    const chain = await resolveFolderChain(email, input.parentId);

    const folderLevelsNearestFirst: SkipSegment[][] = [];
    if (chain.folderIds.length > 0) {
      const folderRows = await db.skipSegments
        .where("[userEmail+folderId]")
        .anyOf(chain.folderIds.map((folderId) => [email, folderId]))
        .toArray();

      const byFolder = new Map<string, SkipSegment[]>();
      for (const segment of toSegments(folderRows)) {
        if (segment.scope.kind !== "folder") continue;
        const key = segment.scope.folderId;
        const level = byFolder.get(key);
        if (level === undefined) byFolder.set(key, [segment]);
        else level.push(segment);
      }

      for (const folderId of chain.folderIds) {
        const level = byFolder.get(folderId);
        // An empty level would still be walked correctly, but leaving it out
        // keeps `folderLevelCount` an honest count of contributing folders.
        if (level !== undefined) folderLevelsNearestFirst.push(level);
      }
    }

    const layered = resolveLayeredSegments(
      fileSegments,
      folderLevelsNearestFirst,
    );
    const precedence = applyChapterPrecedence(
      layered,
      input.chapters ?? [],
      input.trackId,
    );

    return {
      active: precedence.active,
      chapterSuppressed: precedence.suppressed,
      fileSegmentCount: fileSegments.filter(
        (segment) => segment.deleted !== true,
      ).length,
      folderLevelCount: folderLevelsNearestFirst.length,
    };
  } catch (err: unknown) {
    await captureError({
      level: "error",
      source: SOURCE,
      message: `resolve-track-failed: ${classifyError(err)}`,
    });
    return emptyResolution();
  }
}

/** One empty resolution: the failure and no-account shapes must not drift. */
function emptyResolution(): TrackSkipResolution {
  return {
    active: [],
    chapterSuppressed: [],
    fileSegmentCount: 0,
    folderLevelCount: 0,
  };
}
