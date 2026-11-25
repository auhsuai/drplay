import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { DriveFile } from "../../db/db";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { MAX_ANCESTOR_DEPTH, resolveFolderChain } from "./folderChain";

// captureError is mocked so a Dexie failure can be asserted (once, warn level)
// without writing to the real error-log table — and so the failure path is
// proved to be the only thing that logs.
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn(async () => {}),
}));

vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));

const EMAIL = "user@example.com";

function folderRow(id: string, parentId: string): DriveFile {
  return {
    id,
    name: `folder-${id}`,
    mimeType: "application/vnd.google-apps.folder",
    parentId,
    trashed: false,
    isFolder: true,
    userEmail: EMAIL,
  };
}

async function seedFolders(rows: DriveFile[]): Promise<void> {
  await db.files.bulkPut(rows);
}

beforeEach(async () => {
  captureErrorMock.mockClear();
  await db.files.clear();
});

afterEach(async () => {
  await db.files.clear();
});

describe("resolveFolderChain", () => {
  it("returns only the direct parent when it hangs off the Drive root", async () => {
    await seedFolders([folderRow("album", ROOT_FOLDER_ID)]);

    const result = await resolveFolderChain(EMAIL, "album");

    expect(result.folderIds).toEqual(["album"]);
    expect(result.truncated).toBe(false);
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("walks a deep chain nearest-first", async () => {
    await seedFolders([
      folderRow("A", ROOT_FOLDER_ID),
      folderRow("B", "A"),
      folderRow("C", "B"),
    ]);

    const result = await resolveFolderChain(EMAIL, "C");

    // Nearest first: direct parent, then grandparent, then the root folder.
    expect(result.folderIds).toEqual(["C", "B", "A"]);
    expect(result.truncated).toBe(false);
  });

  it("keeps an id whose mirror row is missing, then stops", async () => {
    // "C" has no row: it may still hold segments, but its parent is unknown.
    await seedFolders([folderRow("A", ROOT_FOLDER_ID)]);

    const result = await resolveFolderChain(EMAIL, "C");

    expect(result.folderIds).toEqual(["C"]);
    expect(result.truncated).toBe(false);
  });

  it("returns an empty chain for a direct parent of root", async () => {
    const result = await resolveFolderChain(EMAIL, ROOT_FOLDER_ID);

    expect(result.folderIds).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("returns an empty chain when there is no direct parent", async () => {
    expect(await resolveFolderChain(EMAIL, undefined)).toEqual({
      folderIds: [],
      truncated: false,
    });
    expect(await resolveFolderChain(EMAIL, "")).toEqual({
      folderIds: [],
      truncated: false,
    });
  });

  it("stops on a self-parenting row instead of looping", async () => {
    await seedFolders([folderRow("loop", "loop")]);

    const result = await resolveFolderChain(EMAIL, "loop");

    expect(result.folderIds).toEqual(["loop"]);
    expect(result.truncated).toBe(true);
  });

  it("stops on a two-folder cycle", async () => {
    await seedFolders([folderRow("A", "B"), folderRow("B", "A")]);

    const result = await resolveFolderChain(EMAIL, "A");

    // A was pushed once; the walk sees A again and bails out.
    expect(result.folderIds).toEqual(["A", "B"]);
    expect(result.truncated).toBe(true);
  });

  it("caps the walk at MAX_ANCESTOR_DEPTH and flags truncation", async () => {
    const total = MAX_ANCESTOR_DEPTH + 3;
    const rows: DriveFile[] = [];
    for (let depth = 0; depth < total; depth += 1) {
      const id = `f-${String(depth)}`;
      // f-0 is the deepest; each row's parent is the next one up, and the
      // topmost row hangs off every folder's chain end.
      rows.push(
        folderRow(
          id,
          depth === total - 1 ? ROOT_FOLDER_ID : `f-${String(depth + 1)}`,
        ),
      );
    }
    await seedFolders(rows);

    const result = await resolveFolderChain(EMAIL, "f-0");

    expect(result.folderIds).toHaveLength(MAX_ANCESTOR_DEPTH);
    expect(result.truncated).toBe(true);
    expect(result.folderIds[0]).toBe("f-0");
  });

  it("degrades to an empty chain and logs once when Dexie fails", async () => {
    const getSpy = vi
      .spyOn(db.files, "get")
      .mockRejectedValue(new Error("connection lost"));

    const result = await resolveFolderChain(EMAIL, "album");

    expect(result).toEqual({ folderIds: [], truncated: false });
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "skipSegments/folderChain",
      }),
    );
    getSpy.mockRestore();
  });
});
