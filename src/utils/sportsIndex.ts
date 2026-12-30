import { db } from "../db/db";
import type { SportsFixtureRow, SportsSyncStateRow } from "../db/db";
import { captureError } from "./errorLog";
import type { SportsHealth, SportsListResult } from "./sportsApi";
import {
  isSportsFinishedExpired,
  mergeSportsFixtures,
  parseSportsIsoMs,
  type SportsMergeResult,
} from "./sportsFixtures";

const SOURCE = "sportsIndex";
export const SPORTS_FIXTURES_SCOPE = "fixtures";

function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(classifyError(err));
}

function logFailure(action: string, err: unknown): void {
  void captureError({
    level: "warn",
    source: SOURCE,
    message: `${action}: ${classifyError(err)}`,
  });
}

export async function listSportsFixtures(
  accountId: string,
): Promise<SportsFixtureRow[]> {
  try {
    return await db.sportsFixtures
      .where("accountId")
      .equals(accountId)
      .toArray();
  } catch (err: unknown) {
    logFailure("list-fixtures-failed", err);
    throw toError(err);
  }
}

export async function getSportsSyncState(
  accountId: string,
  scope: string = SPORTS_FIXTURES_SCOPE,
): Promise<SportsSyncStateRow | null> {
  try {
    return (await db.sportsSync.get([accountId, scope])) ?? null;
  } catch (err: unknown) {
    logFailure("sync-state-read-failed", err);
    throw toError(err);
  }
}

/**
 * Merge a fetched list into the cached fixture rows and stamp the sync state.
 * Health fields and finishedAt are preserved by mergeSportsFixtures; expired
 * finished rows are deleted in the same transaction.
 */
export async function applySportsListResult(
  accountId: string,
  result: SportsListResult,
  now: number = Date.now(),
): Promise<SportsMergeResult> {
  try {
    return await db.transaction("rw", db.sportsFixtures, db.sportsSync, async () => {
      const existing = await db.sportsFixtures
        .where("accountId")
        .equals(accountId)
        .toArray();
      const merged = mergeSportsFixtures(accountId, existing, result.matches, now);
      if (merged.rows.length > 0) {
        await db.sportsFixtures.bulkPut(merged.rows);
      }
      if (merged.deleteKeys.length > 0) {
        await db.sportsFixtures.bulkDelete(merged.deleteKeys);
      }
      await db.sportsSync.put({
        accountId,
        scope: SPORTS_FIXTURES_SCOPE,
        lastSyncedAt: now,
        cursor: null,
        updatedAt: now,
      });
      return merged;
    });
  } catch (err: unknown) {
    logFailure("apply-fixtures-failed", err);
    throw toError(err);
  }
}

/**
 * Persist one match's probed health. Returns false when the row vanished
 * (pruned/never cached) without throwing.
 */
export async function updateSportsHealth(
  accountId: string,
  matchId: string,
  health: SportsHealth,
  now: number = Date.now(),
): Promise<boolean> {
  const state: string = health.state;
  if (state !== "green" && state !== "orange" && state !== "red") return false;
  try {
    return await db.transaction("rw", db.sportsFixtures, async () => {
      const existing = await db.sportsFixtures.get([accountId, matchId]);
      if (existing === undefined) return false;
      const checkedAt = parseSportsIsoMs(health.checkedAt) ?? now;
      await db.sportsFixtures.put({
        ...existing,
        health: state,
        healthReason: health.reason,
        healthCheckedAt: checkedAt,
        updatedAt: now,
      });
      return true;
    });
  } catch (err: unknown) {
    logFailure("update-health-failed", err);
    throw toError(err);
  }
}

/** Delete finished matches whose 30-minute visibility window has passed. */
export async function pruneExpiredSportsFixtures(
  accountId: string,
  now: number = Date.now(),
): Promise<number> {
  try {
    return await db.transaction("rw", db.sportsFixtures, async () => {
      const existing = await db.sportsFixtures
        .where("accountId")
        .equals(accountId)
        .toArray();
      const keys = existing
        .filter((row) => isSportsFinishedExpired(row, now))
        .map((row) => [accountId, row.id] as [string, string]);
      if (keys.length > 0) await db.sportsFixtures.bulkDelete(keys);
      return keys.length;
    });
  } catch (err: unknown) {
    logFailure("prune-expired-failed", err);
    throw toError(err);
  }
}
