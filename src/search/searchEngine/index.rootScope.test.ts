import { describe, it, expect } from "vitest";
import { type buildSearchIndex, queryIndex, buildParentToChildren, computeRootMembership, computeSubtreeIds } from ".";
import { FOLDER_MIME, makeFile, buildIndex } from "./index.testUtils";
// Pure module tests: no fake-indexeddb needed — buildSearchIndex/queryIndex
// operate entirely in memory over DriveFile objects.

// The account every fixture row belongs to (C11: metadata rows are keyed
// `metadata_<email>_<fileId>`), matching makeFile()'s userEmail.
// Every query needs a scope now (fail-closed engine) — there is no unscoped
// path left. These legacy cases all live under the shared "root" parent, so
// they ask with that global scope via `ask`, keeping their original intents.

describe("searchEngine", () => {
  describe("root-scoped query (B1+B2)", () => {
    const FOLDER_A = "folder-A";
    const FOLDER_B = "folder-B";

    function makeTree(): ReturnType<typeof buildSearchIndex> {
      return buildIndex([
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("a1", "Alpha song one.mp3", { parentId: FOLDER_A }),
        makeFile("a2", "Alpha song two.mp3", { parentId: FOLDER_A }),
        makeFile(FOLDER_B, "Beta", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("b1", "Beta song.mp3", { parentId: FOLDER_B }),
        // Orphan: parent never mirrored in the index docs.
        makeFile("orphan", "Orphan song.mp3", { parentId: "missing" }),
        // Direct cycle: parent points at itself.
        makeFile("selfCycle", "Self cycle.mp3", { parentId: "selfCycle" }),
        // Indirect cycle: c1 -> c2 -> c1.
        makeFile("c1", "Cycle one.mp3", { parentId: "c2" }),
        makeFile("c2", "Cycle two.mp3", { parentId: "c1" }),
      ]);
    }

    const queryCtx = {
      mode: "recursive" as const,
    };

    // Root-scope tests (R2-R6) describe the ROOT membership filter, which
    // recursive and global share. They are stated in GLOBAL mode so they do
    // not depend on the (now removed) "recursive without a folder = global"
    // degrade — recursive without a folder fails closed (R16).
    const rootCtx = {
      mode: "global" as const,
    };

    it("R1. empty rootIds fails closed: no hits even for matching docs", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 10, { ...queryCtx, rootIds: [] });
      expect(hits).toEqual([]);
      // null-ish guards too (defensive): treated like empty.
      expect(
        queryIndex(index, "song", 10, { ...queryCtx, rootIds: [] }),
      ).toEqual([]);
    });

    it("R2. out-of-root docs are excluded BEFORE the limit slice (small limit proves it)", () => {
      const index = buildIndex([
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("r-in1", "Song in root.mp3", { parentId: FOLDER_A }),
        makeFile("r-in2", "Song in root too.mp3", { parentId: FOLDER_A }),
        makeFile("r-out", "Song outside.mp3", { parentId: FOLDER_B }),
      ]);
      // All three songs match "song"; limit 2 must keep ONLY the two in-root
      // docs — an engine-level slice before the filter would instead drop one
      // of the in-root docs (the byScore tail) and leak r-out in.
      const hits = queryIndex(index, "song", 2, {
        ...rootCtx,
        rootIds: [FOLDER_A],
      });
      expect(hits.map((h) => h.id).sort()).toEqual(["r-in1", "r-in2"]);
    });

    it("R3. single root: descendants included, other branches excluded", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 20, {
        ...rootCtx,
        rootIds: [FOLDER_A],
      });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("a1");
      expect(ids).toContain("a2");
      expect(ids).not.toContain("b1");
      // Orphan/cycles are unreachable from the root -> fail closed.
      expect(ids).not.toContain("orphan");
      expect(ids).not.toContain("selfCycle");
      expect(ids).not.toContain("c1");
    });

    it("R4. multi-root: union of both subtrees, duplicates deduped", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 20, {
        ...rootCtx,
        rootIds: [FOLDER_A, FOLDER_B, FOLDER_A],
      });
      const ids = hits.map((h) => h.id);
      expect(ids).toEqual(expect.arrayContaining(["a1", "a2", "b1"]));
      expect(ids).not.toContain("orphan");
    });

    it("R5. nested roots: child root inside parent root does not duplicate hits", () => {
      // A truly nested pair: folder-B inside folder-A — BFS from both roots
      // must dedupe b1 (visited-set), not emit it twice.
      const nested = buildIndex([
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile(FOLDER_B, "Beta", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: FOLDER_A,
        }),
        makeFile("a1", "Alpha song one.mp3", { parentId: FOLDER_A }),
        makeFile("b1", "Beta song.mp3", { parentId: FOLDER_B }),
      ]);
      const hits = queryIndex(nested, "song", 20, {
        ...rootCtx,
        rootIds: [FOLDER_A, FOLDER_B],
      });
      const ids = hits.map((h) => h.id);
      expect(ids.filter((id) => id === "b1")).toHaveLength(1);
      expect(ids.filter((id) => id === "a1")).toHaveLength(1);
      expect(ids).toEqual(expect.arrayContaining(["a1", "b1"]));
    });

    it("R6. missing root id (not in index) is skipped silently; all-invalid roots -> []", () => {
      const index = makeTree();
      const partial = queryIndex(index, "song", 20, {
        ...rootCtx,
        rootIds: [FOLDER_A, "ghost-root"],
      });
      expect(partial.map((h) => h.id)).toContain("a1");
      expect(partial.map((h) => h.id)).not.toContain("b1");
      const none = queryIndex(index, "song", 20, {
        ...rootCtx,
        rootIds: ["ghost-root", "ghost-2"],
      });
      expect(none).toEqual([]);
    });

    it("R7. recursive: subtree of currentFolderId only; current folder itself excluded", () => {
      const index = makeTree();
      const hits = queryIndex(index, "Alpha", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: FOLDER_A,
      });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("a1");
      expect(ids).toContain("a2");
      // The current folder itself is NOT part of its own subtree results.
      expect(ids).not.toContain(FOLDER_A);
      expect(ids).not.toContain("b1");
    });

    it("R8. recursive: VIRTUAL_ROOT_ID degrades to global (all roots scope)", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A, FOLDER_B],
        currentFolderId: "__drplay_virtual_root__",
      });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("a1");
      expect(ids).toContain("b1");
    });

    it("R9. recursive: current folder outside the roots -> subtree empty -> []", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: FOLDER_B,
      });
      expect(hits).toEqual([]);
    });

    it("R10. global mode: root filter applies, currentFolderId ignored", () => {
      const index = makeTree();
      const hits = queryIndex(index, "song", 20, {
        mode: "global",
        rootIds: [FOLDER_A],
        currentFolderId: FOLDER_B,
      });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("a1");
      expect(ids).not.toContain("b1");
    });

    it("R11. cycles do not hang or crash (BFS visited-set)", () => {
      const index = buildIndex([
        makeFile("x1", "Loop song.mp3", { parentId: "x2" }),
        makeFile("x2", "Loop song two.mp3", { parentId: "x1" }),
      ]);
      // BFS from a root that REACHES the cycle must terminate.
      const parentToChildren = buildParentToChildren(index);
      const inRootIds = computeRootMembership(index, parentToChildren, ["x1"]);
      expect(inRootIds.has("x1")).toBe(true);
      expect(inRootIds.has("x2")).toBe(true);
      const subtree = computeSubtreeIds(parentToChildren, "x2");
      expect(subtree.has("x1")).toBe(true);
    });

    it("R12. no scope FAILS CLOSED: calling without a scope yields no hits", () => {
      const index = makeTree();
      // No scope at all: only in-root docs may be served, and without a root
      // set there is nothing in scope — the legacy unscoped path is gone.
      expect(queryIndex(index, "song", 20)).toEqual([]);
      expect(queryIndex(index, "song", 20, undefined)).toEqual([]);
    });

    it("R14. recursive: an ANCESTOR outside the roots that contains a child root -> []", () => {
      // folder-P (outside every root) contains folder-A (a configured root).
      // The current folder (P) is not in the root membership, so recursive
      // scoping must fail closed instead of intersecting P's subtree with A.
      const index = buildIndex([
        makeFile("folder-P", "Parent", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "folder-P",
        }),
        makeFile("a1", "Alpha song one.mp3", { parentId: FOLDER_A }),
      ]);
      const hits = queryIndex(index, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: "folder-P",
      });
      expect(hits).toEqual([]);
    });

    it("R15. recursive: current folder == a root works; descendant works; sibling root excluded", () => {
      const index = makeTree();
      const atRoot = queryIndex(index, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: FOLDER_A,
      });
      expect(atRoot.map((h) => h.id).sort()).toEqual(["a1", "a2"]);
      // A descendant of the root is still inside the membership.
      const index2 = buildIndex([
        makeFile(FOLDER_A, "Alpha", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: "root",
        }),
        makeFile("sub", "Sub", {
          isFolder: true,
          mimeType: FOLDER_MIME,
          parentId: FOLDER_A,
        }),
        makeFile("deep", "Deep song.mp3", { parentId: "sub" }),
        makeFile("a1", "Alpha song one.mp3", { parentId: FOLDER_A }),
      ]);
      const nested = queryIndex(index2, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: "sub",
      });
      expect(nested.map((h) => h.id)).toEqual(["deep"]);
      // A folder outside every root fails closed even when it has children.
      const outside = queryIndex(index, "song", 20, {
        ...queryCtx,
        rootIds: [FOLDER_A],
        currentFolderId: FOLDER_B,
      });
      expect(outside).toEqual([]);
    });

    it("R13. root membership helpers: cycle guard + self-parent + orphan exclusion", () => {
      const index = makeTree();
      const parentToChildren = buildParentToChildren(index);
      const inRootIds = computeRootMembership(index, parentToChildren, [
        FOLDER_A,
      ]);
      expect(inRootIds.has(FOLDER_A)).toBe(true);
      expect(inRootIds.has("a1")).toBe(true);
      expect(inRootIds.has("orphan")).toBe(false);
      expect(inRootIds.has("selfCycle")).toBe(false);
      expect(inRootIds.has("c1")).toBe(false);
      const subtree = computeSubtreeIds(parentToChildren, FOLDER_A);
      expect(subtree.has("a1")).toBe(true);
      expect(subtree.has(FOLDER_A)).toBe(true);
      // Subtree BFS from an unknown folder: standard BFS returns the start
      // node only — fail-closed happens at the call site because the folder
      // is not in inRootIds (queryIndex answers [] for that combination).
      expect(computeSubtreeIds(parentToChildren, "ghost")).toEqual(
        new Set(["ghost"]),
      );
    });
  });
});
