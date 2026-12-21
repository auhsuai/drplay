import type { DriveFileItem } from "../driveTypes";
import { db } from "../../db/db";
import type { ChapterDto } from "./types";

export const EMAIL = "listener@example.com";
export const FOLDER_ID = "folder-1";
export const CACHED_AT = 1_700_000_000_000;
export const PROXY_PORT = 45678;

/** One video entry as the Drive listing returns it. */
export function entry(
  id: string,
  name = `${id}.mkv`,
  overrides: Partial<DriveFileItem> = {},
): DriveFileItem {
  return {
    id,
    name,
    mimeType: "video/x-matroska",
    size: "1024",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** One chapter as the Rust command serialises it. */
export function chapter(title = "Intro"): ChapterDto {
  return {
    title,
    start: 0,
    end: 90,
    duration: 1400,
    titles: [{ title, language: "eng" }],
  };
}

/**
 * One macrotask boundary: long enough for Dexie's scheduler to deliver the
 * results it has queued, short enough that a test doing this a few times stays
 * fast. Only used AFTER `waitUntil` has established the state being asserted.
 */
export async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });
}

/**
 * Wait until `predicate` holds, polling across macrotasks.
 *
 * Used instead of a fixed number of `flush()` ticks because the scan's
 * cache-first lookups go through Dexie, whose operations resolve on their own
 * scheduler: a fixed tick count is a race, while this waits for the state to
 * actually happen and fails loudly if it never does.
 */
export async function waitUntil(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  for (let tick = 0; tick < 200; tick++) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Wait until the chapter table holds `expected` rows. */
export async function waitForRowCount(expected: number): Promise<void> {
  for (let tick = 0; tick < 200; tick++) {
    if ((await db.chapters.count()) === expected) return;
    await flush();
  }
  throw new Error(`timed out waiting for ${String(expected)} cached rows`);
}

/**
 * Release every pending gate until there is nothing left to release.
 *
 * A released slot lets the next queued file start, which pushes a NEW gate — so
 * "release what is there now, once" can strand a read that started in between
 * and hang the scan forever. This loops until a full wave needs no release,
 * which means every queued read has been let through (or, after an abort, that
 * the scan stopped starting new ones).
 */
export async function drainGates(
  gates: (() => void)[],
  onWave?: () => void,
): Promise<void> {
  for (let wave = 0; wave < 200; wave++) {
    // Read through a helper: TypeScript narrows `gates.length` after the first
    // comparison and would call the second check unreachable, even though
    // `flush()` lets a read push a new gate in between (see this function's
    // JSDoc).
    if (pendingGateCount(gates) === 0) {
      // One more tick: a read finishing right now may still push the next gate.
      await flush();
      if (pendingGateCount(gates) === 0) return;
    }
    for (const release of gates.splice(0, gates.length)) release();
    await flush();
    onWave?.();
  }
  throw new Error("timed out draining the fake reader");
}

/** Live gate count. A call boundary keeps the count honest across awaits. */
export function pendingGateCount(gates: readonly (() => void)[]): number {
  return gates.length;
}

/** Read the drain flag through a call so neither await narrows it to `false`. */
export function isSettled(state: { settled: boolean }): boolean {
  return state.settled;
}
