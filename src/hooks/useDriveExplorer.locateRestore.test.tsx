// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveExplorer } from "./useDriveExplorer";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import type { LocateMyDriveSnapshot } from "../utils/locateReturn";

const FOLDER_A = "folder-a";
const FOLDER_B = "folder-b";

function makeFile(id: string, name: string, parentId: string): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

async function seedFolder(folderId: string, prefix: string, count: number) {
  const rows = Array.from({ length: count }, (_, i) =>
    makeFile(`${prefix}${String(i)}`, `${prefix}-${String(i)}.mp3`, folderId),
  );
  await db.files.bulkPut(rows);
}

function snapshot(
  over: Partial<LocateMyDriveSnapshot> = {},
): LocateMyDriveSnapshot {
  return {
    restoreId: 1,
    folderId: FOLDER_B,
    page: 2,
    searchQuery: "",
    sortOption: "name_natural",
    selectedIds: ["b50", "b51"],
    isSelectionMode: true,
    selectionAnchorId: "b50",
    focusedItemId: "b50",
    scrollOffset: 900,
    ...over,
  };
}

function renderExplorer(
  initial: {
    folderId: string;
    locateRestore: LocateMyDriveSnapshot | null;
  } = { folderId: FOLDER_A, locateRestore: null },
) {
  return renderHook(
    ({
      folderId,
      locateRestore,
    }: {
      folderId: string;
      locateRestore: LocateMyDriveSnapshot | null;
    }) =>
      useDriveExplorer(
        folderId,
        folderId,
        null,
        () => {},
        undefined,
        "name_natural",
        locateRestore,
      ),
    { initialProps: initial },
  );
}

describe("useDriveExplorer locate return restore (slice 4.3)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: "root", name: "My Drive" }],
        myDriveScroll: null,
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [], myDriveScroll: null });
      useAuthStore.setState({ userProfile: null });
    });
  });

  it("restores page and selection after returning to the source folder instead of resetting them", async () => {
    await seedFolder(FOLDER_A, "a", 120);
    await seedFolder(FOLDER_B, "b", 120);
    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });
    expect(view.result.current.currentPage).toBe(1);

    // Locate navigated A -> B; first render of B without restore resets state.
    view.rerender({ folderId: FOLDER_B, locateRestore: null });
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });
    expect(view.result.current.currentPage).toBe(1);
    expect(view.result.current.isSelectionMode).toBe(false);

    // Esc/Backspace restores the saved context for A = B here (destination B
    // is also the source of the next locate); snapshot says page 2/selected.
    view.rerender({ folderId: FOLDER_B, locateRestore: snapshot() });
    await waitFor(() => {
      expect(view.result.current.currentPage).toBe(2);
    });
    expect(view.result.current.currentItems[0]?.id).toBe("b50");
    expect(Array.from(view.result.current.selectedIds)).toEqual(["b50", "b51"]);
    expect(view.result.current.isSelectionMode).toBe(true);
    expect(view.result.current.selectionAnchorId).toBe("b50");

    // Clearing the one-shot prop must not re-apply or reset.
    view.rerender({ folderId: FOLDER_B, locateRestore: null });
    expect(view.result.current.currentPage).toBe(2);
    expect(Array.from(view.result.current.selectedIds)).toEqual(["b50", "b51"]);
  });

  it("a newer restore id applies a new snapshot once", async () => {
    await seedFolder(FOLDER_B, "b", 120);
    const view = renderExplorer({
      folderId: FOLDER_B,
      locateRestore: null,
    });
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });

    view.rerender({
      folderId: FOLDER_B,
      locateRestore: snapshot({ restoreId: 2, page: 3, selectedIds: ["b100"] }),
    });
    await waitFor(() => {
      expect(view.result.current.currentPage).toBe(3);
    });
    expect(Array.from(view.result.current.selectedIds)).toEqual(["b100"]);

    view.rerender({
      folderId: FOLDER_B,
      locateRestore: snapshot({
        restoreId: 3,
        page: 1,
        selectedIds: ["b0"],
        isSelectionMode: false,
      }),
    });
    await waitFor(() => {
      expect(view.result.current.currentPage).toBe(1);
    });
    expect(Array.from(view.result.current.selectedIds)).toEqual(["b0"]);
    expect(view.result.current.isSelectionMode).toBe(false);
  });

  it("restores the saved search query without the folder-change reset wiping it", async () => {
    await seedFolder(FOLDER_A, "a", 20);
    await seedFolder(FOLDER_B, "b", 20);
    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(20);
    });

    view.rerender({
      folderId: FOLDER_B,
      locateRestore: snapshot({
        page: 1,
        searchQuery: "b-1",
        selectedIds: [],
        isSelectionMode: false,
        selectionAnchorId: null,
        focusedItemId: null,
        scrollOffset: 0,
      }),
    });

    expect(view.result.current.searchQuery).toBe("b-1");
    expect(view.result.current.currentPage).toBe(1);
  });
});
