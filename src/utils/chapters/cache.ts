/**
 * The Dexie cache in front of the embedded-chapter reader.
 *
 * ## Why cache at all
 *
 * A chapter read is cheap but not free: ~13 KB of Range requests against Drive
 * per file (see `src-tauri/src/chapters/mod.rs`). Doing that on every play of
 * every episode is the kind of background traffic the app already fights; the
 * feature is decoration, so it may spend a read once and never again.
 *
 * ## Why the KEY is the validity check
 *
 * The primary key is `[userEmail+trackId+fileSize+modifiedTime]`. There is no
 * `isValid` flag to maintain and no sweep to run: a re-encoded file has a
 * different size or modified time, so it has a different key, so it MISSES. The
 * old row can never be mistaken for the new one — that is the entire
 * invalidation story, and it holds without any code running.
 *
 * ## Why a negative entry matters as much as a positive one
 *
 * Most files carry no chapters at all (or a container this reader does not
 * understand). Without caching that verdict, EVERY play of EVERY such file pays
 * a full range read against Drive and gets the same "no chapters" answer. So
 * `status: "none"` is stored exactly like a real list and is just as much a hit.
 *
 * ## Why the DTOs are stored instead of the classification
 *
 * Classification is pure and costs microseconds. Storing the raw titles means a
 * keyword-table improvement (or a language switch, since the display title is
 * chosen at read time) applies to already-cached files on their next play, with
 * no cache invalidation and no migration. The cache holds only what the network
 * bought.
 */

import { db } from "../../db/db";
import type { ChapterCacheRow } from "../../db/db";
import { captureError } from "../errorLog";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "../storageKeys";
import { filterChapterDtos } from "./dto";
import type { ChapterDto } from "./types";

const SOURCE = "chapters/cache";

/**
 * Timing hazard the skip-segment repository also guards against: the account
 * email only lands AFTER the best-effort userinfo fetch, so a read/write in that
 * window would land in the shared `"default"` bucket — the exact cross-account
 * leak the per-user keys exist to prevent. Refuse the sentinel: no cache
 * read/write, and the caller falls through to a live read.
 */
function resolveRealUserEmail(): string | null {
  const email = getCurrentUserEmail();
  if (!email || email === DEFAULT_USER_EMAIL) return null;
  return email;
}

/** Name + message only: no stack, no payload, no ids, no email. */
function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

/**
 * Normalise a version field for the key.
 *
 * `undefined`/`NaN`/`Infinity` become `0` and an absent timestamp becomes `""`,
 * because Dexie cannot index an `undefined` key path: such a row would be
 * written but never found again, i.e. a cache that quietly never hits. Every
 * unknown version field collapses onto ONE "unknown" key, which is correct — a
 * file whose size Drive did not report cannot be told apart from the same file
 * after re-encoding, and that limitation is preferable to never caching it.
 */
function normaliseSize(fileSize: number | undefined): number {
  if (fileSize === undefined) return 0;
  if (!Number.isFinite(fileSize) || fileSize <= 0) return 0;
  return Math.floor(fileSize);
}

function normaliseModifiedTime(modifiedTime: string | undefined): string {
  return modifiedTime ?? "";
}

/** One key tuple, in the order the compound primary key declares. */
export type ChapterCacheKey = [string, string, number, string];

export function chapterCacheKey(
  userEmail: string,
  trackId: string,
  fileSize: number | undefined,
  modifiedTime: string | undefined,
): ChapterCacheKey {
  return [
    userEmail,
    trackId,
    normaliseSize(fileSize),
    normaliseModifiedTime(modifiedTime),
  ];
}

/** The cached answer, in the form the reader produces. */
export type CachedChapterAnswer =
  { status: "chapters"; chapters: ChapterDto[] } | { status: "none" };

/**
 * Read the cached answer for this exact file version, or `null` on a miss.
 *
 * A miss is the normal case on a first play, so it is NOT logged: logging every
 * first play would bury the real failures. A storage FAILURE is logged once —
 * the cache then behaves as if it were empty, which costs a read and nothing
 * else.
 */
export async function readCachedChapters(input: {
  trackId: string;
  fileSize: number | undefined;
  modifiedTime: string | undefined;
}): Promise<CachedChapterAnswer | null> {
  const email = resolveRealUserEmail();
  if (email === null) return null;

  try {
    const row = await db.chapters.get(
      chapterCacheKey(email, input.trackId, input.fileSize, input.modifiedTime),
    );
    if (row === undefined) return null;
    if (row.status === "none") return { status: "none" };
    // A row written by an older build: keep the DTOs that are still usable and
    // drop the rest, so one malformed chapter cannot put `NaN` seconds on the
    // rail. An emptied list is a MISS, not a "no chapters" verdict — caching the
    // verdict would hide real chapters for this file version.
    const usable = filterChapterDtos(row.chapters);
    if (usable.length === 0) return null;
    return { status: "chapters", chapters: usable };
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `read-failed: ${classifyError(err)}`,
    });
    return null;
  }
}

/**
 * Store an answer, replacing every other version of the same file.
 *
 * The delete is what keeps the table bounded: a file edited five times would
 * otherwise leave five rows, four of them unreachable by any lookup. It runs in
 * the SAME transaction as the write so a crash between the two cannot leave the
 * old rows behind forever.
 *
 * Write failures are logged and swallowed: the cache is an optimisation, and a
 * full disk (quota) must not fail a chapter read that already succeeded.
 */
export async function writeCachedChapters(
  input: {
    trackId: string;
    fileSize: number | undefined;
    modifiedTime: string | undefined;
  },
  answer: CachedChapterAnswer,
  cachedAt: number,
): Promise<void> {
  const email = resolveRealUserEmail();
  if (email === null) return;

  const key = chapterCacheKey(
    email,
    input.trackId,
    input.fileSize,
    input.modifiedTime,
  );
  const row: ChapterCacheRow = {
    userEmail: key[0],
    trackId: key[1],
    fileSize: key[2],
    modifiedTime: key[3],
    status: answer.status,
    chapters: answer.status === "chapters" ? answer.chapters : [],
    cachedAt,
  };

  try {
    await db.transaction("rw", db.chapters, async () => {
      // Every row of this file for this account: the superseded ones.
      await db.chapters
        .where("[userEmail+trackId]")
        .equals([email, input.trackId])
        .delete();
      await db.chapters.put(row);
    });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `write-failed: ${classifyError(err)}`,
    });
  }
}

/**
 * Delete every cached answer for one file, for the CURRENT account.
 *
 * The folder scan is the caller: a file that left the folder can never be asked
 * for again (no play, no scan reaches that id with THIS folder's listing), so
 * its rows are unreachable for good and only take space and quota. Scoped by
 * `[userEmail+trackId]` — the same index `writeCachedChapters` deletes through —
 * so a second account's rows for the same Drive id are never touched.
 *
 * Returns the number of rows removed, which is what the scan reports as
 * "removed"; 0 is a normal answer (a file that was never read).
 *
 * Failures are logged and swallowed: the cache is an optimisation, and a scan
 * must not fail because a cleanup delete did.
 */
export async function deleteCachedChaptersForTrack(
  trackId: string,
): Promise<number> {
  const email = resolveRealUserEmail();
  if (email === null) return 0;

  try {
    return await db.chapters
      .where("[userEmail+trackId]")
      .equals([email, trackId])
      .delete();
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `delete-failed: ${classifyError(err)}`,
    });
    return 0;
  }
}

/** Test-only: drop the chapter cache (schema tests share one fake IndexedDB). */
export async function clearChapterCacheForTest(): Promise<void> {
  await db.chapters.clear();
}
