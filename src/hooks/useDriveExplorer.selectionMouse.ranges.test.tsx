// @vitest-environment jsdom
import { ROOT_ID, seed, seedOutOfIdOrder, mount, mountWith, displayedIds, selectedArray, click } from "./useDriveExplorerSelectionTestUtils";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveExplorer } from "./useDriveExplorer";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";



describe("useDriveExplorer mouse selection (Windows Explorer semantics)", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
      });
      useAuthStore.setState({ userProfile: null });
    });
  });

  afterEach(async () => {
    await db.files.clear();
    await db.metadataCache.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
      useAuthStore.setState({ userProfile: null });
    });
  });

  it("10. Shift+click with an anchor that left the displayed list behaves like a plain click", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.setIsSelectionMode(true);
      view.result.current.setSelectionAnchorId("id-gone");
    });

    click(view.result.current, displayed[1] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual([displayed[1]]);
    expect(view.result.current.selectionAnchorId).toBe(displayed[1]);
    view.unmount();
  });

  it("11. a range spans every page — it follows filteredItems, not the page slice", async () => {
    await seed(120); // 3 pages at ITEMS_PER_PAGE = 50
    const view = mount();
    await mountWith(view, 120);
    const displayed = displayedIds(view.result.current);

    click(view.result.current, displayed[0] ?? "", { ctrlKey: true });
    act(() => {
      view.result.current.setCurrentPage(2);
    });
    expect(view.result.current.currentPage).toBe(2);
    // Index 60 lives on page 2; the anchor (index 0) is on page 1.
    expect(view.result.current.currentItems.length).toBe(50);

    click(view.result.current, displayed[60] ?? "", { shiftKey: true });

    expect(view.result.current.selectedIds.size).toBe(61);
    expect(view.result.current.selectedIds.has(displayed[61] ?? "")).toBe(
      false,
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    view.unmount();
  });

  it("11b. search results range in the order the search displays them", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);

    act(() => {
      view.result.current.setSearchQuery("track");
    });
    await waitFor(() => {
      expect(view.result.current.hasSearchQuery).toBe(true);
      expect(view.result.current.filteredItems.length).toBe(3);
    });
    const displayed = displayedIds(view.result.current);
    expect(displayed).toHaveLength(3);

    click(view.result.current, displayed[0] ?? "", { ctrlKey: true });
    click(view.result.current, displayed[1] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(0, 2).sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectedIds.has(displayed[2] ?? "")).toBe(false);
    view.unmount();
  });

  it("12a. changing the search query resets the anchor together with the selection", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";
    click(view.result.current, id, { ctrlKey: true });
    expect(view.result.current.selectionAnchorId).toBe(id);

    act(() => {
      view.result.current.setSearchQuery("zzz");
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("12b. changing the sort resets the anchor", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";
    click(view.result.current, id, { ctrlKey: true });

    view.rerender({ sortOption: "modifiedTime desc" });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    view.unmount();
  });

  it("12bb. navigating to another folder resets the anchor", async () => {
    await seedOutOfIdOrder();
    const view = renderHook(
      ({ folderId }: { folderId: string }) =>
        useDriveExplorer(folderId, "My Drive", null, () => {}),
      { initialProps: { folderId: ROOT_ID } },
    );
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(3);
    });
    const id = displayedIds(view.result.current)[0] ?? "";
    click(view.result.current, id, { ctrlKey: true });
    expect(view.result.current.selectionAnchorId).toBe(id);

    view.rerender({ folderId: "another-folder" });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("12c. exitSelection() clears the ids, the anchor and the mode (Escape / toolbar X)", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";
    click(view.result.current, id, { ctrlKey: true });

    act(() => {
      view.result.current.exitSelection();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("12d. the virtual root keeps an empty selection and a null anchor", async () => {
    await seed(2);
    const view = mount(VIRTUAL_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isVirtualRoot).toBe(true);
    });

    act(() => {
      view.result.current.setIsSelectionMode(true);
      view.result.current.setSelectedIds(new Set(["f0"]));
      view.result.current.setSelectionAnchorId("f0");
    });

    expect(view.result.current.isSelectionMode).toBe(false);
    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    view.unmount();
  });

  it("12e. the stale-id guard clears the anchor with the rejection", async () => {
    await seed(2);
    const view = mount(ROOT_ID, "tok");
    await mountWith(view, 2);

    act(() => {
      view.result.current.setIsSelectionMode(true);
      view.result.current.setSelectedIds(new Set(["f0", "gone"]));
      view.result.current.setSelectionAnchorId("gone");
    });

    await act(async () => {
      await view.result.current.handleBulkDelete(() => {});
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });
});
