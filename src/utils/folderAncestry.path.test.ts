// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { createFolderPathResolver } from "./folderAncestry";
import type { FolderAncestryDriveLookups } from "./folderAncestry";
import { ROOT_FOLDER_ID } from "./driveConstants";
import type { RootFolder } from "./rootFolders";

function folderRow(id: string, name: string, parentId: string) {
  return {
    id,
    name,
    mimeType: "application/vnd.google-apps.folder",
    parentId,
    trashed: false,
    isFolder: true,
    userEmail: "default",
  };
}

async function seedFolders(
  rows: Array<{ id: string; name: string; parentId: string }>,
): Promise<void> {
  await db.files.bulkPut(
    rows.map((row) => folderRow(row.id, row.name, row.parentId)),
  );
}

function makeResolver(
  rootFolders: RootFolder[],
  extra: Partial<Parameters<typeof createFolderPathResolver>[0]> = {},
) {
  return createFolderPathResolver({
    rootFolders,
    ownerEmail: "default",
    ...extra,
  });
}

beforeEach(async () => {
  localStorage.clear();
  await db.files.clear();
});

describe("createFolderPathResolver folder paths", () => {
  it("resolves a multi-level chain under a configured multi-root with the virtual root prefix", async () => {
    await seedFolders([
      { id: "action", name: "Action", parentId: "root-movie" },
      {
        id: "teresa",
        name: "难忘的Teresa Teng",
        parentId: "action",
      },
    ]);
    const resolver = makeResolver([
      { id: "root-movie", name: "Movie" },
      { id: "root-music", name: "Music" },
    ]);

    expect(await resolver.resolveFolderPath("teresa")).toBe(
      "Root Folders / Movie / Action / 难忘的Teresa Teng",
    );
    expect(await resolver.resolveFolderPath("action")).toBe(
      "Root Folders / Movie / Action",
    );
    expect(await resolver.resolveFolderPath("root-movie")).toBe(
      "Root Folders / Movie",
    );
  });

  it("uses root.name for a single configured root even when the source is not Google", async () => {
    await seedFolders([
      { id: "movies", name: "Movies", parentId: "telegram--1001" },
    ]);
    const resolver = makeResolver([
      { id: "telegram--1001", name: "My Channel", source: "telegram" },
    ]);

    expect(await resolver.resolveFolderPath("telegram--1001")).toBe(
      "My Channel",
    );
    expect(await resolver.resolveFolderPath("movies")).toBe(
      "My Channel / Movies",
    );
  });

  it("uses the shared root name for a single shared root and virtual prefix when multi-root", async () => {
    await seedFolders([
      { id: "shared-sub", name: "Sub", parentId: "shared-1" },
    ]);
    const single = makeResolver([
      { id: "shared-1", name: "Shared With Me", source: "shared" },
    ]);
    expect(await single.resolveFolderPath("shared-sub")).toBe(
      "Shared With Me / Sub",
    );

    const multi = makeResolver([
      { id: "google-root", name: "My Drive", source: "google" },
      { id: "shared-1", name: "Shared With Me", source: "shared" },
    ]);
    expect(await multi.resolveFolderPath("shared-sub")).toBe(
      "Root Folders / Shared With Me / Sub",
    );
  });

  it("falls back to the single-root label at the legacy/Drive root boundary", async () => {
    await seedFolders([
      { id: "a", name: "A", parentId: ROOT_FOLDER_ID },
      { id: "b", name: "B", parentId: "a" },
      { id: "legacy-child", name: "Legacy Child", parentId: "legacy-root" },
    ]);
    const legacy = makeResolver([], { legacyRootId: "legacy-root" });

    expect(await legacy.resolveFolderPath(ROOT_FOLDER_ID)).toBe("My Drive");
    expect(await legacy.resolveFolderPath("b")).toBe("My Drive / A / B");
    expect(await legacy.resolveFolderPath("legacy-child")).toBe(
      "My Drive / Legacy Child",
    );
  });

  it("resolves a Telegram topic folder to its configured channel root without Drive API calls", async () => {
    const lookups: FolderAncestryDriveLookups = {
      fetchParentId: vi.fn(),
      fetchFolderName: vi.fn(),
    };
    const resolver = makeResolver(
      [{ id: "telegram--1001", name: "My Channel", source: "telegram" }],
      { lookups },
    );
    expect(await resolver.resolveFolderPath("telegram-topic:-1001:7")).toBe(
      "My Channel",
    );
    // Unknown Telegram parent ids never go to the Drive API and never invent a
    // "Search Result" label.
    expect(await resolver.resolveFolderPath("telegram-999")).toBeUndefined();
    expect(lookups.fetchParentId).not.toHaveBeenCalled();
    expect(lookups.fetchFolderName).not.toHaveBeenCalled();
  });

  it("returns undefined for empty, missing, partial, cyclic and over-deep chains", async () => {
    await seedFolders([
      { id: "a", name: "A", parentId: "b" },
      { id: "b", name: "B", parentId: "a" },
      { id: "self", name: "Self", parentId: "self" },
      { id: "orphan", name: "Orphan", parentId: "missing-parent" },
    ]);
    let deepParent = ROOT_FOLDER_ID;
    const deep: Array<{ id: string; name: string; parentId: string }> = [];
    for (let i = 0; i < 25; i += 1) {
      const id = `deep-${String(i)}`;
      deep.push({ id, name: `Deep ${String(i)}`, parentId: deepParent });
      deepParent = id;
    }
    await seedFolders(deep);
    const resolver = makeResolver([]);

    expect(await resolver.resolveFolderPath("   ")).toBeUndefined();
    expect(await resolver.resolveFolderPath("not-in-mirror")).toBeUndefined();
    expect(await resolver.resolveFolderPath("orphan")).toBeUndefined();
    expect(await resolver.resolveFolderPath("a")).toBeUndefined();
    expect(await resolver.resolveFolderPath("self")).toBeUndefined();
    expect(await resolver.resolveFolderPath(deepParent)).toBeUndefined();
  });

  it("uses injected Drive lookups when mirror rows are missing", async () => {
    const lookups: FolderAncestryDriveLookups = {
      fetchParentId: vi.fn((id: string) =>
        Promise.resolve(id === "remote-child" ? "remote-parent" : "my-root"),
      ),
      fetchFolderName: vi.fn((id: string) =>
        Promise.resolve(
          id === "remote-child" ? "Remote Child" : "Remote Parent",
        ),
      ),
    };
    const resolver = makeResolver([{ id: "my-root", name: "My Drive" }], {
      lookups,
    });

    expect(await resolver.resolveFolderPath("remote-child")).toBe(
      "My Drive / Remote Parent / Remote Child",
    );
    expect(lookups.fetchFolderName).toHaveBeenCalledWith(
      "remote-child",
      undefined,
    );
    expect(lookups.fetchParentId).toHaveBeenCalledWith(
      "remote-parent",
      undefined,
    );
  });

  it("caches mirror reads and folder paths across files sharing folders", async () => {
    await seedFolders([
      { id: "shared-parent", name: "Shared", parentId: "root-1" },
      { id: "child-a", name: "A", parentId: "shared-parent" },
      { id: "child-b", name: "B", parentId: "shared-parent" },
    ]);
    const getSpy = vi.spyOn(db.files, "get");
    const resolver = makeResolver([{ id: "root-1", name: "My Drive" }]);

    const [pathA, pathB] = await Promise.all([
      resolver.resolveFolderPath("child-a"),
      resolver.resolveFolderPath("child-b"),
    ]);
    expect(pathA).toBe("My Drive / Shared / A");
    expect(pathB).toBe("My Drive / Shared / B");
    const idsRead = getSpy.mock.calls.map((call) => {
      const key = call[0] as [string, string];
      return key[1];
    });
    expect([...idsRead].sort()).toEqual([
      "child-a",
      "child-b",
      "shared-parent",
    ]);

    getSpy.mockClear();
    expect(await resolver.resolveFolderPath("child-a")).toBe(
      "My Drive / Shared / A",
    );
    expect(await resolver.resolveFolderPath("shared-parent")).toBe(
      "My Drive / Shared",
    );
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("rejects with AbortError and stops when the signal is aborted", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedResolver = makeResolver([], {
      signal: preAborted.signal,
    });
    await expect(
      preAbortedResolver.resolveFolderPath("folder"),
    ).rejects.toMatchObject({ name: "AbortError" });

    const controller = new AbortController();
    const lookups: FolderAncestryDriveLookups = {
      fetchParentId: vi.fn(),
      fetchFolderName: vi.fn(
        (_id: string, signal?: AbortSignal) =>
          new Promise<string | undefined>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      ),
    };
    const resolver = makeResolver([{ id: "my-root", name: "My Drive" }], {
      lookups,
      signal: controller.signal,
    });
    const pending = resolver.resolveFolderPath("slow-folder");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
