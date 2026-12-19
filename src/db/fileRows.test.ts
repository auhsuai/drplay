import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db, type DriveFile } from "./db";
import {
  canonicalParent,
  upsertFileRows,
  wipeFileRowsForUser,
  type UpsertableFileRow,
} from "./fileRows";
import { ROOT_FOLDER_ID } from "../utils/driveConstants";
import { captureError } from "../utils/errorLog";

vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedCaptureError = vi.mocked(captureError);

function makeRow(
  overrides: Partial<UpsertableFileRow> & Pick<UpsertableFileRow, "id">,
): UpsertableFileRow {
  return {
    name: "song.mp3",
    mimeType: "audio/mpeg",
    trashed: false,
    isFolder: false,
    userEmail: "user@example.com",
    ...overrides,
  };
}

describe("canonicalParent", () => {
  it("prefers parents[0] of the response as the single source of truth", () => {
    expect(canonicalParent(["folder-Y", "other"])).toBe("folder-Y");
  });

  it("returns undefined when parents is undefined (no root fallback)", () => {
    expect(canonicalParent(undefined)).toBeUndefined();
  });

  it("returns undefined when parents is an empty array (no root fallback)", () => {
    expect(canonicalParent([])).toBeUndefined();
  });

  it("returns a non-empty parent unchanged", () => {
    expect(canonicalParent(["abc"])).toBe("abc");
  });

  it("returns undefined when parents[0] is an empty string", () => {
    expect(canonicalParent([""])).toBeUndefined();
  });

  it("returns undefined when parents[0] is whitespace only", () => {
    expect(canonicalParent(["   "])).toBeUndefined();
  });
});

describe("upsertFileRows", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.files.clear();
  });

  it("stamps userEmail and derives parentId from parents[0] of the response", async () => {
    await upsertFileRows(
      [makeRow({ id: "f1", name: "Đổi thay.mp3", parents: ["folder-Y"] })],
      "user@example.com",
    );

    const row = await db.files.get(["user@example.com", "f1"]);
    expect(row).toMatchObject({
      id: "f1",
      name: "Đổi thay.mp3",
      mimeType: "audio/mpeg",
      trashed: false,
      isFolder: false,
      parentId: "folder-Y",
      userEmail: "user@example.com",
    });
    // The raw parents array must not leak into the stored row.
    expect(row).not.toHaveProperty("parents");
  });

  it("is idempotent per PK id: a second call with different parents overwrites, never duplicates", async () => {
    await upsertFileRows(
      [makeRow({ id: "f1", parents: ["folder-X"] })],
      "user@example.com",
    );
    await upsertFileRows(
      [makeRow({ id: "f1", parents: ["folder-Z"] })],
      "user@example.com",
    );

    const all = await db.files.toArray();
    expect(all).toHaveLength(1);
    expect(all[0]?.parentId).toBe("folder-Z");
  });

  it("performs the read-modify-write inside ONE rw transaction (atomic against interleaved writers)", async () => {
    // Call-through spies: the real Dexie methods must keep running inside
    // whatever transaction scope the writer establishes. A plain-promise stub
    // would break the transaction zone (and measure nothing).
    const realBulkGet = db.files.bulkGet.bind(db.files);
    const realBulkPut = db.files.bulkPut.bind(db.files);
    const seenTransactions: unknown[] = [];
    vi.spyOn(db.files, "bulkGet").mockImplementation((keys) => {
      seenTransactions.push(Dexie.currentTransaction);
      return realBulkGet(keys);
    });
    vi.spyOn(db.files, "bulkPut").mockImplementation((rows) => {
      seenTransactions.push(Dexie.currentTransaction);
      return realBulkPut(rows);
    });

    await upsertFileRows(
      [makeRow({ id: "atomic", parents: ["folder-A"] })],
      "user@example.com",
    );

    // Both halves must run inside the SAME explicit transaction. As two
    // auto-committing table calls they were separate transactions, so a
    // competing writer (e.g. a local mirror db.files.update) could land
    // between the read and the write and be overwritten by the stale snapshot.
    expect(seenTransactions).toHaveLength(2);
    expect(seenTransactions[0]).toBeTruthy();
    expect(seenTransactions[0]).toBe(seenTransactions[1]);
  });

  it("throws a named TypeError on empty/whitespace ownerEmail BEFORE writing anything", async () => {
    await upsertFileRows(
      [makeRow({ id: "keep", parents: ["folder-K"] })],
      "ok@example.com",
    );

    await expect(upsertFileRows([], "")).rejects.toThrow(TypeError);
    await expect(upsertFileRows([], "   ")).rejects.toThrow(/ownerEmail/);

    // Fail fast: the invalid call must not have touched existing rows.
    await expect(
      upsertFileRows([makeRow({ id: "nope", parents: ["folder-K"] })], ""),
    ).rejects.toThrow(TypeError);
    expect(await db.files.get(["ok@example.com", "nope"])).toBeUndefined();
    expect(await db.files.get(["ok@example.com", "keep"])).toBeDefined();
  });

  it("persists rows missing optional fields (undefined passthrough) under their verified parent", async () => {
    await upsertFileRows(
      [makeRow({ id: "bare", parents: ["folder-X"] })],
      "user@example.com",
    );

    const row = await db.files.get(["user@example.com", "bare"]);
    expect(row?.size).toBeUndefined();
    expect(row?.modifiedTime).toBeUndefined();
    expect(row?.metadata).toBeUndefined();
    expect(row?.trashed).toBe(false);
    expect(row?.isFolder).toBe(false);
    expect(row?.parentId).toBe("folder-X");
  });

  it("skips parentless rows entirely and reports ONE summary warning per call", async () => {
    mockedCaptureError.mockClear();

    await upsertFileRows(
      [
        makeRow({ id: "orphan-1" }),
        makeRow({ id: "orphan-2", parents: [] }),
        makeRow({ id: "kept", parents: ["folder-X"] }),
      ],
      "user@example.com",
    );

    // No sentinel/"root" row is written for a row whose parent cannot be
    // verified — the old `?? ROOT_FOLDER_ID` fallback poisoned the root bucket.
    expect(
      await db.files.get(["user@example.com", "orphan-1"]),
    ).toBeUndefined();
    expect(
      await db.files.get(["user@example.com", "orphan-2"]),
    ).toBeUndefined();
    expect(await db.files.get(["user@example.com", "kept"])).toBeDefined();

    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "db/fileRows",
        message: expect.stringContaining("skippedCount=2") as unknown as string,
      }),
    );
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("total=3") as unknown as string,
      }),
    );
  });

  it("skips rows whose only parent source is blank and counts them in the ONE summary warning", async () => {
    mockedCaptureError.mockClear();

    await upsertFileRows(
      [
        makeRow({ id: "blank-parent", parents: [""] }),
        makeRow({ id: "space-parent", parents: ["   "] }),
        makeRow({ id: "kept", parents: ["folder-X"] }),
      ],
      "user@example.com",
    );

    // Blank ids are not usable parents: neither "" nor "   " may become a
    // stored parentId.
    expect(
      await db.files.get(["user@example.com", "blank-parent"]),
    ).toBeUndefined();
    expect(
      await db.files.get(["user@example.com", "space-parent"]),
    ).toBeUndefined();
    expect(await db.files.get(["user@example.com", "kept"])).toBeDefined();

    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "db/fileRows",
        message: expect.stringContaining("skippedCount=2") as unknown as string,
      }),
    );
  });

  describe("capabilities and resourceKey persistence", () => {
    it("persists capabilities/resourceKey and preserves them when a later row omits them", async () => {
      await upsertFileRows(
        [
          makeRow({
            id: "shared-row",
            parents: ["folder-A"],
            capabilities: { canDownload: true, canEdit: false },
            resourceKey: "rk-1",
          }),
        ],
        "user@example.com",
      );
      const stored = await db.files.get(["user@example.com", "shared-row"]);
      expect(stored?.capabilities).toEqual({
        canDownload: true,
        canEdit: false,
      });
      expect(stored?.resourceKey).toBe("rk-1");

      await upsertFileRows(
        [makeRow({ id: "shared-row", parents: ["folder-A"] })],
        "user@example.com",
      );
      const preserved = await db.files.get(["user@example.com", "shared-row"]);
      expect(preserved?.capabilities).toEqual({
        canDownload: true,
        canEdit: false,
      });
      expect(preserved?.resourceKey).toBe("rk-1");
    });
  });

  // Metadata is app-local state (a pre-existing schema field that never comes
  // from the Drive API — app code writes it with db.files.update), so
  // sync-mapped rows arrive without it. bulkPut replaces whole rows, so the
  // writer must re-attach the existing metadata or every sync would silently
  // erase it.
  describe("metadata survival across sync upserts", () => {
    const PLAYABLE_FLAG = { format: "m4a", streamUnplayable: true };

    it("preserves existing metadata when the incoming row has none", async () => {
      await upsertFileRows(
        [
          makeRow({
            id: "flagged",
            parents: ["folder-A"],
            metadata: PLAYABLE_FLAG,
          }),
        ],
        "user@example.com",
      );

      await upsertFileRows(
        [makeRow({ id: "flagged", parents: ["folder-S"] })],
        "user@example.com",
      );

      expect(
        (await db.files.get(["user@example.com", "flagged"]))?.metadata,
      ).toEqual(PLAYABLE_FLAG);
    });

    it("lets an incoming row WITH metadata replace the stored one", async () => {
      await upsertFileRows(
        [
          makeRow({
            id: "replaced",
            parents: ["folder-A"],
            metadata: PLAYABLE_FLAG,
          }),
        ],
        "user@example.com",
      );

      await upsertFileRows(
        [
          makeRow({
            id: "replaced",
            parents: ["folder-A"],
            metadata: { format: "mp3" },
          }),
        ],
        "user@example.com",
      );

      expect(
        (await db.files.get(["user@example.com", "replaced"]))?.metadata,
      ).toEqual({ format: "mp3" });
    });

    it("leaves a brand-new row's metadata undefined (no empty object)", async () => {
      await upsertFileRows(
        [makeRow({ id: "fresh", parents: ["folder-A"] })],
        "user@example.com",
      );

      const row = await db.files.get(["user@example.com", "fresh"]);
      expect(row).toBeDefined();
      expect(row?.metadata).toBeUndefined();
      expect("metadata" in (row as DriveFile)).toBe(true);
      expect(row?.metadata).not.toBeNull();
    });

    it("handles all three cases in ONE batch upsert call", async () => {
      await db.files.bulkPut([
        {
          ...makeRow({ id: "keep-me" }),
          userEmail: "user@example.com",
          metadata: PLAYABLE_FLAG,
        } as DriveFile,
        {
          ...makeRow({ id: "overwrite-me" }),
          userEmail: "user@example.com",
          metadata: { format: "old" },
        } as DriveFile,
      ]);

      await upsertFileRows(
        [
          makeRow({ id: "keep-me", parents: ["folder-A"] }), // incoming w/o metadata -> preserved
          makeRow({
            id: "overwrite-me",
            parents: ["folder-A"],
            metadata: { format: "new" },
          }), // incoming wins
          makeRow({ id: "brand-new", parents: ["folder-A"] }), // no existing -> undefined
        ],
        "user@example.com",
      );

      const kept = await db.files.get(["user@example.com", "keep-me"]);
      const over = await db.files.get(["user@example.com", "overwrite-me"]);
      const fresh = await db.files.get(["user@example.com", "brand-new"]);
      expect(kept?.metadata).toEqual(PLAYABLE_FLAG);
      expect(over?.metadata).toEqual({ format: "new" });
      expect(fresh?.metadata).toBeUndefined();
    });
  });

  // Sync-pass stamp: the completion sweep deletes rows the CURRENT pass did not
  // see, so every row a pass writes must carry that pass's id. A writer that
  // does not know about passes (delta sync, on-demand folder listing, upload
  // completion) must not erase an existing stamp — same contract as metadata.
  describe("seenPassId stamping", () => {
    it("writes the provided pass id onto the row", async () => {
      await upsertFileRows(
        [makeRow({ id: "stamped", parents: ["folder-A"] })],
        "user@example.com",
        undefined,
        { seenPassId: "pass-1" },
      );

      expect(
        (await db.files.get(["user@example.com", "stamped"]))?.seenPassId,
      ).toBe("pass-1");
    });

    it("keeps the stored stamp when the writer omits the option", async () => {
      await upsertFileRows(
        [makeRow({ id: "keep-stamp", parents: ["folder-A"] })],
        "user@example.com",
        undefined,
        { seenPassId: "pass-old" },
      );

      await upsertFileRows(
        [makeRow({ id: "keep-stamp", parents: ["folder-B"] })],
        "user@example.com",
      );

      const row = await db.files.get(["user@example.com", "keep-stamp"]);
      expect(row?.parentId).toBe("folder-B");
      expect(row?.seenPassId).toBe("pass-old");
    });

    it("replaces the stamp when a newer pass writes the row", async () => {
      await upsertFileRows(
        [makeRow({ id: "restamp", parents: ["folder-A"] })],
        "user@example.com",
        undefined,
        { seenPassId: "pass-old" },
      );

      await upsertFileRows(
        [makeRow({ id: "restamp", parents: ["folder-A"] })],
        "user@example.com",
        undefined,
        { seenPassId: "pass-new" },
      );

      expect(
        (await db.files.get(["user@example.com", "restamp"]))?.seenPassId,
      ).toBe("pass-new");
    });

    it("preserves metadata AND the old stamp in the same sync upsert", async () => {
      await upsertFileRows(
        [
          makeRow({
            id: "both",
            parents: ["folder-A"],
            metadata: { format: "m4a" },
          }),
        ],
        "user@example.com",
        undefined,
        { seenPassId: "pass-old" },
      );

      await upsertFileRows(
        [makeRow({ id: "both", parents: ["folder-C"] })],
        "user@example.com",
      );

      const row = await db.files.get(["user@example.com", "both"]);
      expect(row?.metadata).toEqual({ format: "m4a" });
      expect(row?.seenPassId).toBe("pass-old");
    });
  });

  // Upload-completion rows: the resumable-upload response is narrowed by
  // asDriveFileItem and never carries `parents[]`, so the caller passes the
  // parent ITSELF sent in the upload request as a fallback source of truth.
  describe("knownParents fallback", () => {
    afterEach(async () => {
      await db.files.clear();
    });

    it("uses knownParents as parentId when the row carries no own parents", async () => {
      await upsertFileRows([makeRow({ id: "up1" })], "user@example.com", [
        "folder-Q",
      ]);

      const row = await db.files.get(["user@example.com", "up1"]);
      expect(row?.parentId).toBe("folder-Q");
    });

    it("prefers the row's OWN parents over the caller-supplied knownParents", async () => {
      await upsertFileRows(
        [makeRow({ id: "up2", parents: ["folder-own"] })],
        "user@example.com",
        ["folder-known"],
      );

      expect((await db.files.get(["user@example.com", "up2"]))?.parentId).toBe(
        "folder-own",
      );
    });

    it("uses knownParents when the row's own parents array is empty", async () => {
      await upsertFileRows(
        [makeRow({ id: "up-empty", parents: [] })],
        "user@example.com",
        ["folder-known"],
      );

      expect(
        (await db.files.get(["user@example.com", "up-empty"]))?.parentId,
      ).toBe("folder-known");
    });

    it("skips the row when neither the row nor the caller knows the parent", async () => {
      await upsertFileRows([makeRow({ id: "up3" })], "user@example.com");

      expect(await db.files.get(["user@example.com", "up3"])).toBeUndefined();
    });
  });
});

// S-07 contract: the writer must REPORT what it actually did, so a caller can
// tell "consumed the change" apart from "wrote the row". A parentless row stays
// an intentional skip (not written, not an error), but it can no longer be
// mistaken for a successful upsert by a caller that never inspects the result.
describe("upsertFileRows result contract (written vs parentless-skipped)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.files.clear();
  });

  it("reports writtenCount and skippedParentlessCount for a mixed batch", async () => {
    const result = await upsertFileRows(
      [
        makeRow({ id: "w1", parents: ["folder-X"] }),
        makeRow({ id: "orphan-1" }),
        makeRow({ id: "orphan-2", parents: [] }),
        makeRow({ id: "w2", parents: ["folder-Y"] }),
      ],
      "user@example.com",
    );

    expect(result).toEqual({ writtenCount: 2, skippedParentlessCount: 2 });
    expect(await db.files.get(["user@example.com", "w1"])).toBeDefined();
    expect(await db.files.get(["user@example.com", "w2"])).toBeDefined();
    expect(
      await db.files.get(["user@example.com", "orphan-1"]),
    ).toBeUndefined();
  });

  it("reports the skip count when EVERY row is parentless (empty write path)", async () => {
    const result = await upsertFileRows(
      [makeRow({ id: "orphan-3" }), makeRow({ id: "orphan-4", parents: [""] })],
      "user@example.com",
    );

    expect(result).toEqual({ writtenCount: 0, skippedParentlessCount: 2 });
    expect(await db.files.count()).toBe(0);
  });

  it("reports zero counts for an empty input (nothing-to-write early return)", async () => {
    await expect(upsertFileRows([], "user@example.com")).resolves.toEqual({
      writtenCount: 0,
      skippedParentlessCount: 0,
    });
  });

  it("counts a row saved through knownParents as written, not skipped", async () => {
    const result = await upsertFileRows(
      [makeRow({ id: "up-known" })],
      "user@example.com",
      ["folder-Q"],
    );

    expect(result).toEqual({ writtenCount: 1, skippedParentlessCount: 0 });
    expect(
      (await db.files.get(["user@example.com", "up-known"]))?.parentId,
    ).toBe("folder-Q");
  });

  it("still reports the skip count while a Dexie write failure propagates", async () => {
    vi.spyOn(db.files, "bulkPut").mockRejectedValueOnce(
      new Error("simulated quota failure"),
    );

    const attempt = upsertFileRows(
      [
        makeRow({ id: "fail-write", parents: ["folder-X"] }),
        makeRow({ id: "o5" }),
      ],
      "user@example.com",
    );

    await expect(attempt).rejects.toThrow(/simulated quota failure/);
    expect(
      await db.files.get(["user@example.com", "fail-write"]),
    ).toBeUndefined();
  });
});

// Logout account-boundary wipe (schema v10): filesV2 rows are keyed
// [userEmail+id], so a logout wipes ONLY the logged-out account's mirror by
// ranging over the compound primary key. Contract mirrors
// wipePersistedMetadataCache: Dexie failures are logged and RESOLVED (a
// fire-and-forget caller treats resolution as "wipe finished"), while an
// invalid ownerEmail rejects eagerly with a named TypeError BEFORE any query.
describe("wipeFileRowsForUser", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.files.clear();
  });

  function ownedRow(id: string, email: string): DriveFile {
    return {
      id,
      name: `${id}.mp3`,
      mimeType: "audio/mpeg",
      parentId: "root",
      trashed: false,
      isFolder: false,
      userEmail: email,
    };
  }

  it("wipes EVERY row of the target account (playable, non-playable, folder) and keeps other accounts' rows", async () => {
    await db.files.bulkPut([
      ownedRow("mp3-A", "a@x"),
      {
        ...ownedRow("wma-A", "a@x"),
        name: "old.wma",
        mimeType: "audio/x-ms-wma",
      },
      {
        ...ownedRow("folder-A", "a@x"),
        name: "Folder",
        mimeType: "application/vnd.google-apps.folder",
        isFolder: true,
      },
      ownedRow("mp3-B", "b@x"),
      {
        ...ownedRow("wma-B", "b@x"),
        name: "theirs.wma",
        mimeType: "audio/x-ms-wma",
      },
    ]);

    await expect(wipeFileRowsForUser("a@x")).resolves.toBeUndefined();

    expect(await db.files.get(["a@x", "mp3-A"])).toBeUndefined();
    expect(await db.files.get(["a@x", "wma-A"])).toBeUndefined();
    expect(await db.files.get(["a@x", "folder-A"])).toBeUndefined();
    // The other account's mirror is untouched.
    expect(await db.files.get(["b@x", "mp3-B"])).toBeDefined();
    expect(await db.files.get(["b@x", "wma-B"])).toBeDefined();
    expect(await db.files.count()).toBe(2);
  });

  it("throws a named TypeError on empty/whitespace ownerEmail BEFORE touching any row", async () => {
    await upsertFileRows([ownedRow("keep", "ok@x")], "ok@x", [ROOT_FOLDER_ID]);

    await expect(wipeFileRowsForUser("")).rejects.toThrow(TypeError);
    await expect(wipeFileRowsForUser("   ")).rejects.toThrow(/ownerEmail/);
    await expect(
      wipeFileRowsForUser(undefined as unknown as string),
    ).rejects.toThrow(/ownerEmail/);

    // Fail fast: the invalid calls must not have deleted anything.
    expect(await db.files.get(["ok@x", "keep"])).toBeDefined();
  });

  it("NEVER rejects when Dexie fails: logs a warn and resolves instead", async () => {
    await upsertFileRows([ownedRow("survivor", "a@x")], "a@x", [
      ROOT_FOLDER_ID,
    ]);
    vi.spyOn(db.files, "where").mockImplementation(() => {
      throw new Error("simulated IDB failure");
    });

    await expect(wipeFileRowsForUser("a@x")).resolves.toBeUndefined();
    // Best-effort contract: the failed wipe must not have half-deleted data.
    expect(await db.files.get(["a@x", "survivor"])).toBeDefined();
  });
});
