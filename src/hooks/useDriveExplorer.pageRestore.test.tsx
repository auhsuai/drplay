// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveExplorer } from "./useDriveExplorer";
import { myDriveScopeKey, useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { getCurrentUserEmail } from "../utils/storageKeys";

// Regression companion to MainContent.scrollRestore.test.tsx: restoring the
// scroll offset is pointless if the listing falls back to page 1, because the
// offset then describes rows of a page that is no longer rendered. The page
// state therefore survives the unmount through the same record that carries
// the offset (driveStore.myDriveScroll), and must still reset to page 1 for
// every change of RESULT SET (the existing reset contract).

const ROOT_ID = "root";

function makeFile(id: string, name: string): DriveFile {
  return {
    id,
    name,
    mimeType: "audio/mpeg",
    parentId: ROOT_ID,
    trashed: false,
    isFolder: false,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    size: 1000,
    userEmail: "default",
  };
}

async function seedFiles(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) =>
    makeFile(`f${String(i)}`, `track-${String(i)}.mp3`),
  );
  await db.files.bulkPut(rows);
}

function makeRecord(over: {
  scope?: string;
  page?: number;
  sortOption?: string;
  searchQuery?: string;
}) {
  return {
    scope: over.scope ?? myDriveScopeKey(getCurrentUserEmail(), ROOT_ID),
    page: over.page ?? 2,
    sortOption: over.sortOption ?? "name_natural",
    searchQuery: over.searchQuery ?? "",
    offset: 900,
    snapshot: [],
  };
}

function renderExplorer() {
  return renderHook(
    ({ folderName }: { folderName: string }) =>
      useDriveExplorer(ROOT_ID, folderName, null, () => {}),
    { initialProps: { folderName: "My Drive" } },
  );
}

describe("useDriveExplorer page restore across a tab-switch unmount", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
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

  it("starts on the page recorded for THIS folder instead of page 1", async () => {
    await seedFiles(120); // 3 pages at ITEMS_PER_PAGE = 50
    act(() => {
      useDriveStore.setState({ myDriveScroll: makeRecord({ page: 2 }) });
    });

    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });

    expect(view.result.current.currentPage).toBe(2);
    // Page 2 really is the rendered window: rows 50..99.
    expect(view.result.current.currentItems[0]?.id).toBe("f50");
    view.unmount();
  });

  it("ignores a record from another folder, another sort or an active search", async () => {
    await seedFiles(120);
    act(() => {
      useDriveStore.setState({
        myDriveScroll: makeRecord({
          scope: myDriveScopeKey(getCurrentUserEmail(), "folder-other"),
          page: 3,
        }),
      });
    });
    const otherFolder = renderExplorer();
    await waitFor(() => {
      expect(otherFolder.result.current.filteredItems.length).toBe(120);
    });
    expect(otherFolder.result.current.currentPage).toBe(1);
    otherFolder.unmount();

    act(() => {
      useDriveStore.setState({
        myDriveScroll: makeRecord({ page: 3, sortOption: "size desc" }),
      });
    });
    const otherSort = renderExplorer();
    await waitFor(() => {
      expect(otherSort.result.current.filteredItems.length).toBe(120);
    });
    expect(otherSort.result.current.currentPage).toBe(1);
    otherSort.unmount();

    // A recorded search result set is a different listing from the plain one.
    act(() => {
      useDriveStore.setState({
        myDriveScroll: makeRecord({ page: 3, searchQuery: "track-1" }),
      });
    });
    const searchRecord = renderExplorer();
    await waitFor(() => {
      expect(searchRecord.result.current.filteredItems.length).toBe(120);
    });
    expect(searchRecord.result.current.currentPage).toBe(1);
    searchRecord.unmount();
  });

  it("still resets to page 1 when the result set changes, and drops the stored position", async () => {
    await seedFiles(120);
    act(() => {
      useDriveStore.setState({ myDriveScroll: makeRecord({ page: 2 }) });
    });
    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });
    expect(view.result.current.currentPage).toBe(2);

    act(() => {
      view.result.current.setSearchMode("recursive");
    });

    expect(view.result.current.currentPage).toBe(1);
    // The captured offset belonged to the previous result set: it is dropped
    // (never replayable onto these rows) even though the record itself
    // survives so the page can be mirrored.
    const record = useDriveStore.getState().myDriveScroll;
    expect(record?.offset).toBe(0);
    expect(record?.snapshot).toEqual([]);
    expect(record?.page).toBe(1);
    view.unmount();
  });

  it("a page change keeps the record's page in sync but invalidates its offset", async () => {
    await seedFiles(120);
    act(() => {
      useDriveStore.setState({ myDriveScroll: makeRecord({ page: 2 }) });
    });
    const view = renderExplorer();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(120);
    });

    act(() => {
      view.result.current.setCurrentPage(3);
    });

    const record = useDriveStore.getState().myDriveScroll;
    expect(record?.page).toBe(3);
    // Rows of page 3 were never on screen, so the offset of page 2 must go.
    expect(record?.offset).toBe(0);
    expect(record?.snapshot).toEqual([]);

    // The updater form keeps working for PaginationControls.
    act(() => {
      view.result.current.setCurrentPage((prev) => prev - 1);
    });
    expect(view.result.current.currentPage).toBe(2);
    view.unmount();
  });
});
