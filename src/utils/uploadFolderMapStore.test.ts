// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { captureError } from "./errorLog";
import { DEFAULT_USER_EMAIL, USER_EMAIL_KEY } from "./storageKeys";
import {
  UPLOAD_FOLDER_MAP_KEY_PREFIX,
  UPLOAD_FOLDER_MAP_TTL_MS,
  parseStoredFolderMap,
  persistFolderMap,
  pruneExpiredFolderMaps,
  readFolderMap,
  wipeUploadFolderMapsForUser,
} from "./uploadFolderMapStore";

// P12d: `upload_folder_map::<batchId>` is per-batch Drive state stored in a kv
// table with no account column. Three properties keep it from turning into
// permanent garbage after a logout or a week of not being retried:
// 1. every written row NAMES its owner;
// 2. logout wipes the leaving account's rows (and every row whose owner cannot
//    be proved — legacy pre-P12d rows) while another account's rows survive;
// 3. the boot restore prunes rows past the session TTL.

const LOG_SOURCE = "uploadFolderMapStore";
const A = "a@example.com";
const B = "b@example.com";

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

type Row = { key: string; value: unknown };

function key(batchId: string): string {
  return `${UPLOAD_FOLDER_MAP_KEY_PREFIX}${batchId}`;
}

/** A row in the shape the pre-P12d build wrote: same map, no owner field. */
function legacyRow(batchId: string, createdAt: number): Row {
  return {
    key: key(batchId),
    value: { createdAt, dirs: ["a"], map: { a: "id-a" } },
  };
}

async function ownerOf(batchId: string): Promise<string | undefined> {
  const row = await db.kv.get(key(batchId));
  return parseStoredFolderMap(row?.value)?.userEmail;
}

beforeEach(async () => {
  localStorage.clear();
  await db.kv.clear();
  vi.mocked(captureError).mockClear();
});

describe("persistFolderMap", () => {
  it("stamps the CURRENT account on the value it writes", async () => {
    localStorage.setItem(USER_EMAIL_KEY, A);

    await persistFolderMap("batch-1", {
      createdAt: 1,
      dirs: ["a"],
      map: { a: "id-a" },
    });

    expect(await ownerOf("batch-1")).toBe(A);
    expect(await db.kv.get(key("batch-1"))).toMatchObject({
      value: { createdAt: 1, dirs: ["a"], map: { a: "id-a" } },
    });
  });

  it("records the no-account sentinel as ownerless ('') rather than as an address", async () => {
    // No USER_EMAIL_KEY: getCurrentUserEmail answers DEFAULT_USER_EMAIL, which
    // names no real account and must not read as "owned by 'default'".
    await persistFolderMap("batch-1", {
      createdAt: 1,
      dirs: [],
      map: {},
    });

    expect(await ownerOf("batch-1")).toBe("");
    expect(DEFAULT_USER_EMAIL).not.toBe("");
  });
});

describe("readFolderMap", () => {
  it("still reads a legacy row (no userEmail) — backward compatible", async () => {
    await db.kv.put(legacyRow("batch-1", Date.now()));

    const stored = await readFolderMap("batch-1");

    expect(stored?.map).toEqual({ a: "id-a" });
    // The owner is unknown, not fabricated: the wipe treats it as garbage.
    expect(stored?.userEmail).toBe("");
  });

  it("ignores a row older than the TTL and a malformed row", async () => {
    await db.kv.put(
      legacyRow("old", Date.now() - UPLOAD_FOLDER_MAP_TTL_MS - 1),
    );
    await db.kv.put({ key: key("broken"), value: "not-a-map" });

    expect(await readFolderMap("old")).toBeNull();
    expect(await readFolderMap("broken")).toBeNull();
  });
});

describe("wipeUploadFolderMapsForUser (logout)", () => {
  it("removes the leaving account's maps and legacy maps, keeps the other account's", async () => {
    await db.kv.bulkPut([
      {
        key: key("a-batch"),
        value: {
          userEmail: A,
          createdAt: Date.now(),
          dirs: ["a"],
          map: { a: "id-a" },
        },
      },
      {
        key: key("b-batch"),
        value: {
          userEmail: B,
          createdAt: Date.now(),
          dirs: ["b"],
          map: { b: "id-b" },
        },
      },
      // Written before P12d: nobody can prove whose tree this is.
      legacyRow("legacy-batch", Date.now()),
      // A row under our prefix that does not even parse: same bucket.
      { key: key("broken"), value: "not-a-map" },
      // Not ours: must never be touched by a folder-map wipe.
      { key: "drplay_root_folder", value: "root-1" },
    ]);

    await wipeUploadFolderMapsForUser(A);

    expect(await db.kv.get(key("a-batch"))).toBeUndefined();
    expect(await db.kv.get(key("legacy-batch"))).toBeUndefined();
    expect(await db.kv.get(key("broken"))).toBeUndefined();
    expect(await db.kv.get(key("b-batch"))).toBeDefined();
    expect(await db.kv.get("drplay_root_folder")).toBeDefined();
  });

  it("never throws and never touches a row when no account is identified", async () => {
    localStorage.setItem(USER_EMAIL_KEY, B);
    await db.kv.put(legacyRow("legacy-batch", Date.now()));

    await expect(wipeUploadFolderMapsForUser("")).resolves.toBeUndefined();

    // An unscoped wipe would delete another account's legacy row silently.
    expect(await db.kv.get(key("legacy-batch"))).toBeDefined();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: LOG_SOURCE,
        message: "upload-folder-map-wipe-skipped:no-account",
      }),
    );
  });

  it("resolves even when Dexie fails, and reports it", async () => {
    const failing = vi.spyOn(db.kv, "where").mockImplementation(() => {
      throw new Error("idb down");
    });

    await expect(wipeUploadFolderMapsForUser(A)).resolves.toBeUndefined();
    const report = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(report?.message).toContain("upload-folder-map-wipe-failed");
    failing.mockRestore();
  });
});

describe("pruneExpiredFolderMaps", () => {
  it("deletes the maps past the 7-day TTL and returns how many went", async () => {
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    await db.kv.bulkPut([
      {
        key: key("expired"),
        value: { userEmail: A, createdAt: eightDaysAgo, dirs: [], map: {} },
      },
      {
        key: key("fresh"),
        value: { userEmail: A, createdAt: oneDayAgo, dirs: [], map: {} },
      },
      legacyRow("legacy-expired", eightDaysAgo),
      { key: "drplay_root_folder", value: "root-1" },
    ]);

    await expect(pruneExpiredFolderMaps()).resolves.toBe(2);

    expect(await db.kv.get(key("expired"))).toBeUndefined();
    expect(await db.kv.get(key("legacy-expired"))).toBeUndefined();
    expect(await db.kv.get(key("fresh"))).toBeDefined();
    expect(await db.kv.get("drplay_root_folder")).toBeDefined();
  });

  it("returns 0 without deleting anything when every map is inside the window", async () => {
    await db.kv.put({
      key: key("fresh"),
      value: { userEmail: A, createdAt: Date.now(), dirs: [], map: {} },
    });

    await expect(pruneExpiredFolderMaps()).resolves.toBe(0);
    expect(await db.kv.get(key("fresh"))).toBeDefined();
  });

  it("returns 0 and reports instead of throwing when Dexie fails", async () => {
    const failing = vi.spyOn(db.kv, "where").mockImplementation(() => {
      throw new Error("idb down");
    });

    await expect(pruneExpiredFolderMaps()).resolves.toBe(0);
    const report = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(report?.message).toContain("upload-folder-map-prune-failed");
    failing.mockRestore();
  });
});
