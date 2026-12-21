import { describe, it, expect } from "vitest";
import { type buildSearchIndex, queryIndex } from ".";
import { FOLDER_MIME, makeFile, buildIndex } from "./index.testUtils";
// Pure module tests: no fake-indexeddb needed — buildSearchIndex/queryIndex
// operate entirely in memory over DriveFile objects.

// The account every fixture row belongs to (C11: metadata rows are keyed
// `metadata_<email>_<fileId>`), matching makeFile()'s userEmail.
// Every query needs a scope now (fail-closed engine) — there is no unscoped
// path left. These legacy cases all live under the shared "root" parent, so
// they ask with that global scope via `ask`, keeping their original intents.

describe("searchEngine", () => {
  describe("folder-only query (S1)", () => {
    const ROOT_FOLDER = "folder-root";
    const FOLDER_A = "folder-A";
    const FOLDER_B = "folder-B";
    const FOLDER_X = "folder-X";
    const VIRTUAL_ROOT = "__drplay_virtual_root__";

    // Configured root R -> A -> {"Song a.mp3", B}; B -> "Deep a.mp3".
    // Folder X (WITH its own file) lives outside every configured root.
    // Every one of those names carries the query token "a", so the scope
    // filter — not the term matching — is what decides the result set.
    function makeFolderTree(): ReturnType<typeof buildSearchIndex> {
      return buildIndex([
        makeFile(ROOT_FOLDER, "Root R", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: ROOT_FOLDER,
        }),
        makeFile("song-a", "Song a.mp3", { parentId: FOLDER_A }),
        makeFile(FOLDER_B, "Alpha child", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: FOLDER_A,
        }),
        makeFile("deep-a", "Deep a.mp3", { parentId: FOLDER_B }),
        makeFile(FOLDER_X, "Outside X", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("outside", "Outside a.mp3", { parentId: FOLDER_X }),
      ]);
    }

    const folderScope = {
      mode: "folder" as const,
      rootIds: [ROOT_FOLDER],
    };

    it("E1. folder mode returns ONLY the direct children of the current folder", () => {
      const index = makeFolderTree();
      const hits = queryIndex(index, "a", 20, {
        ...folderScope,
        currentFolderId: FOLDER_A,
      });
      // Direct children of A: the file and the sub-folder (its name matches
      // the query). The grandchild, the outside branch and A ITSELF are not
      // direct children of A, so they can never be hits here.
      expect(hits.map((h) => h.id).sort()).toEqual([FOLDER_B, "song-a"]);
      expect(hits.map((h) => h.id)).not.toContain("deep-a");
      expect(hits.map((h) => h.id)).not.toContain(FOLDER_A);
      expect(hits.map((h) => h.id)).not.toContain("outside");
    });

    it("E2. folder mode WITHOUT a currentFolderId fails closed", () => {
      const index = makeFolderTree();
      expect(queryIndex(index, "a", 20, folderScope)).toEqual([]);
      expect(
        queryIndex(index, "a", 20, { ...folderScope, currentFolderId: "" }),
      ).toEqual([]);
    });

    it("E3. folder mode outside the configured roots fails closed", () => {
      const index = makeFolderTree();
      // X has a matching child of its own, so an unscoped answer would be
      // non-empty: the emptiness here is the root guard, not a thin fixture.
      expect(
        queryIndex(index, "a", 20, {
          ...folderScope,
          currentFolderId: FOLDER_X,
        }),
      ).toEqual([]);
    });

    it("E4. folder mode at VIRTUAL_ROOT scopes to the configured roots themselves", () => {
      const index = buildIndex([
        makeFile("root-one", "Root One", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("root-two", "Root Two", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("inside-one", "One inside.mp3", { parentId: "root-one" }),
      ]);
      const hits = queryIndex(index, "one", 20, {
        mode: "folder",
        rootIds: ["root-one", "root-two"],
        currentFolderId: VIRTUAL_ROOT,
      });
      // Only the root FOLDER rows match; nothing inside them may surface.
      expect(hits.map((h) => h.id)).toEqual(["root-one"]);
      expect(hits[0]?.isFolder).toBe(true);
    });
  });
});
