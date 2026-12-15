// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db, type DriveFile } from "../db/db";
import { useDriveExplorer } from "./useDriveExplorer";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";

// Windows File Explorer selection semantics on the My Drive listing:
// plain click outside selection mode plays/opens (unchanged), Ctrl/Shift click
// enters selection mode, Shift ranges follow the DISPLAYED order (filteredItems,
// never the 50-row page slice), and the anchor survives until a reset.
//
// These tests drive the ONE hook entry point (`handleSelectionClick`) so the
// range math comes from src/utils/selectionRange.ts and nowhere else.

const ROOT_ID = "root";

function makeFile(id: string, name: string, parentId = ROOT_ID): DriveFile {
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

async function seed(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) =>
    makeFile(`f${String(i)}`, `track-${String(i)}.mp3`),
  );
  await db.files.bulkPut(rows);
}

// Names sort in a DIFFERENT order than the ids, so any test that passes while
// iterating ids instead of the displayed order would fail.
async function seedOutOfIdOrder(): Promise<void> {
  await db.files.bulkPut([
    makeFile("id-c", "A-track.mp3"),
    makeFile("id-a", "B-track.mp3"),
    makeFile("id-b", "C-track.mp3"),
  ]);
}

type Explorer = ReturnType<typeof useDriveExplorer>;

function mount(folderId = ROOT_ID, token: string | null = null) {
  return renderHook(
    ({ sortOption }: { sortOption: string }) =>
      useDriveExplorer(
        folderId,
        "My Drive",
        token,
        () => {},
        undefined,
        sortOption,
      ),
    { initialProps: { sortOption: "name_natural" } },
  );
}

async function mountWith(
  view: ReturnType<typeof mount>,
  expected: number,
): Promise<void> {
  await waitFor(() => {
    expect(view.result.current.filteredItems.length).toBe(expected);
  });
}

const displayedIds = (explorer: Explorer): string[] =>
  explorer.filteredItems.map((item) => item.id);

const selectedArray = (explorer: Explorer): string[] =>
  [...explorer.selectedIds].sort((a, b) => a.localeCompare(b));

function click(
  explorer: Explorer,
  clickedId: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
): boolean {
  let consumed = false;
  act(() => {
    consumed = explorer.handleSelectionClick(clickedId, modifiers);
  });
  return consumed;
}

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

  it("1. plain click outside selection mode is NOT consumed and changes nothing", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";

    expect(click(view.result.current, id, {})).toBe(false);

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("2. Ctrl+click outside selection mode enters it with just that item, anchored", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[1] ?? "";

    expect(click(view.result.current, id, { ctrlKey: true })).toBe(true);

    expect(selectedArray(view.result.current)).toEqual([id]);
    expect(view.result.current.selectionAnchorId).toBe(id);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("2b. Cmd (metaKey) is treated as Ctrl", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";

    expect(click(view.result.current, id, { metaKey: true })).toBe(true);

    expect(selectedArray(view.result.current)).toEqual([id]);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("3. Shift+click outside selection mode enters it with just that item, anchored", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[2] ?? "";

    expect(click(view.result.current, id, { shiftKey: true })).toBe(true);

    expect(selectedArray(view.result.current)).toEqual([id]);
    expect(view.result.current.selectionAnchorId).toBe(id);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("4. plain click inside selection mode selects only that row and moves the anchor", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const [first, second] = displayedIds(view.result.current);

    click(view.result.current, first ?? "", { ctrlKey: true });
    click(view.result.current, second ?? "", {});

    expect(selectedArray(view.result.current)).toEqual([second]);
    expect(view.result.current.selectionAnchorId).toBe(second);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("5. Ctrl+click toggles the row and always moves the anchor", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const [first, second] = displayedIds(view.result.current);

    click(view.result.current, first ?? "", { ctrlKey: true });
    click(view.result.current, second ?? "", { ctrlKey: true });
    expect(selectedArray(view.result.current)).toEqual(
      [first, second].sort((a, b) => String(a).localeCompare(String(b))),
    );
    expect(view.result.current.selectionAnchorId).toBe(second);

    // Toggling the anchor itself off keeps the anchor on it (case 3 of the
    // shared helper) and leaves the other row selected.
    click(view.result.current, second ?? "", { ctrlKey: true });
    expect(selectedArray(view.result.current)).toEqual([first]);
    expect(view.result.current.selectionAnchorId).toBe(second);
    view.unmount();
  });

  it("6. Shift+click selects the inclusive displayed range, drops the rest and keeps the anchor", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const displayed = displayedIds(view.result.current);

    // Anchor on the LAST displayed row, then extend to the FIRST: the range is
    // the whole list in DISPLAY order, not the id order.
    click(view.result.current, displayed[2] ?? "", { ctrlKey: true });
    click(view.result.current, displayed[2] ?? "", { ctrlKey: true }); // clear it again, anchor stays
    click(view.result.current, displayed[0] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual(
      [...displayed].sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[2]);
    view.unmount();
  });

  it("7. a second Shift+click recomputes from the SAME anchor (extend then shrink)", async () => {
    await seed(5);
    const view = mount();
    await mountWith(view, 5);
    const displayed = displayedIds(view.result.current);

    click(view.result.current, displayed[0] ?? "", { ctrlKey: true });
    click(view.result.current, displayed[3] ?? "", { shiftKey: true });
    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(0, 4).sort((a, b) => a.localeCompare(b)),
    );

    click(view.result.current, displayed[1] ?? "", { shiftKey: true });
    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(0, 2).sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    view.unmount();
  });

  it("8. a backwards Shift+click builds the range in the other direction", async () => {
    await seed(5);
    const view = mount();
    await mountWith(view, 5);
    const displayed = displayedIds(view.result.current);

    click(view.result.current, displayed[4] ?? "", { ctrlKey: true });
    click(view.result.current, displayed[2] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(2, 5).sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[4]);
    view.unmount();
  });

  it("9. Ctrl+Shift+click unions the range with the current selection and keeps the anchor", async () => {
    await seed(5);
    const view = mount();
    await mountWith(view, 5);
    const displayed = displayedIds(view.result.current);

    // Select rows 0 and 4 first (outside the range we add next).
    click(view.result.current, displayed[0] ?? "", { ctrlKey: true });
    click(view.result.current, displayed[4] ?? "", { ctrlKey: true });
    // Anchor is now row 4; click back to row 0 with ctrl to re-anchor at 0.
    click(view.result.current, displayed[0] ?? "", { ctrlKey: true });
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);

    click(view.result.current, displayed[2] ?? "", {
      ctrlKey: true,
      shiftKey: true,
    });

    expect(selectedArray(view.result.current)).toEqual(
      [displayed[0], displayed[1], displayed[2], displayed[4]]
        .map(String)
        .sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    view.unmount();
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

  it("13. select-all selects every displayed id and anchors the first one", async () => {
    await seed(7);
    const view = mount();
    await mountWith(view, 7);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleToggleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(7);
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);

    act(() => {
      view.result.current.handleToggleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    view.unmount();
  });

  it("13b. select-all over an empty listing anchors null", async () => {
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(0);
    });

    act(() => {
      view.result.current.handleToggleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    view.unmount();
  });

  it("13c. Ctrl+A select-all selects every displayed item, enters mode, anchors first and is idempotent", async () => {
    await seed(7);
    const view = mount();
    await mountWith(view, 7);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(selectedArray(view.result.current)).toEqual(
      [...displayed].sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    expect(view.result.current.isSelectionMode).toBe(true);

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(selectedArray(view.result.current)).toEqual(
      [...displayed].sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("13d. Ctrl+A select-all restores a deselected item and re-anchors the first item", async () => {
    await seed(5);
    const view = mount();
    await mountWith(view, 5);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleSelectAll();
    });
    click(view.result.current, displayed[2] ?? "", { ctrlKey: true });
    expect(view.result.current.selectedIds.size).toBe(4);
    expect(view.result.current.selectionAnchorId).toBe(displayed[2]);

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(5);
    expect(selectedArray(view.result.current)).toEqual(
      [...displayed].sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("13e. Ctrl+A select-all on an empty listing is a no-op (no mode, no anchor)", async () => {
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(0);
    });

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("13f. Ctrl+A select-all is a no-op on the virtual root", async () => {
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: "root-1", name: "Root 1" },
          { id: "root-2", name: "Root 2" },
        ],
      });
    });
    const view = mount(VIRTUAL_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(2);
    });
    expect(view.result.current.isVirtualRoot).toBe(true);

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("13h. Ctrl+A select-all stays a no-op on the virtual root even with search hits", async () => {
    await seedOutOfIdOrder();
    const view = mount(VIRTUAL_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isVirtualRoot).toBe(true);
    });

    act(() => {
      view.result.current.setSearchQuery("track");
    });
    await waitFor(() => {
      expect(view.result.current.hasSearchQuery).toBe(true);
      expect(view.result.current.filteredItems.length).toBe(3);
    });
    // Selection is forced empty at the state source on the virtual root, so
    // Ctrl+A must not enter selection mode or anchor anything there.
    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBeNull();
    expect(view.result.current.isSelectionMode).toBe(false);
    view.unmount();
  });

  it("13g. Ctrl+A select-all during search selects only the current hits in search sort order", async () => {
    await seedOutOfIdOrder();
    await db.files.put(makeFile("id-z", "unrelated.mp3"));
    const view = mount();
    await waitFor(() => {
      expect(view.result.current.filteredItems.length).toBe(4);
    });

    act(() => {
      view.result.current.setSearchQuery("track");
    });
    await waitFor(() => {
      expect(view.result.current.hasSearchQuery).toBe(true);
      expect(view.result.current.filteredItems.length).toBe(3);
    });

    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "asc" });
    });
    await waitFor(() => {
      expect(displayedIds(view.result.current)).toEqual([
        "id-c",
        "id-a",
        "id-b",
      ]);
    });
    const ascending = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(selectedArray(view.result.current)).toEqual(
      [...ascending].sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectedIds.size).toBe(3);
    expect(view.result.current.selectedIds.has("id-z")).toBe(false);
    expect(view.result.current.selectionAnchorId).toBe("id-c");
    expect(view.result.current.isSelectionMode).toBe(true);

    // A search-sort change resets the selection (existing scope rule); the
    // next Ctrl+A follows the NEW displayed order and anchors its first row.
    act(() => {
      view.result.current.setSearchSort({ field: "name", dir: "desc" });
    });
    expect(view.result.current.selectedIds.size).toBe(0);
    await waitFor(() => {
      expect(displayedIds(view.result.current)).toEqual([
        "id-b",
        "id-a",
        "id-c",
      ]);
    });

    act(() => {
      view.result.current.handleSelectAll();
    });

    expect(view.result.current.selectedIds.size).toBe(3);
    expect(view.result.current.selectedIds.has("id-z")).toBe(false);
    expect(view.result.current.selectionAnchorId).toBe("id-b");
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("17. Ctrl+click on the last selected row empties the selection but keeps selection mode", async () => {
    await seedOutOfIdOrder();
    const view = mount();
    await mountWith(view, 3);
    const id = displayedIds(view.result.current)[0] ?? "";
    click(view.result.current, id, { ctrlKey: true });

    click(view.result.current, id, { ctrlKey: true });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  // ---------------------------------------------------------------------
  // Non-mouse entry paths (context-menu "Select multiple items" / keyboard
  // Enter) must anchor the row they select. Without the anchor the next
  // Shift+click degenerated into a single selection (reported bug).
  // ---------------------------------------------------------------------

  it("19. the context-menu entry selects exactly that row AND anchors it", async () => {
    await seed(9);
    const view = mount();
    await mountWith(view, 9);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleEnableSelectionMode(displayed[0] ?? "");
    });

    expect(selectedArray(view.result.current)).toEqual([displayed[0]]);
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });

  it("20. Shift+click right after the context-menu entry spans the whole range (reported bug)", async () => {
    await seed(9);
    const view = mount();
    await mountWith(view, 9);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.handleEnableSelectionMode(displayed[0] ?? "");
    });
    click(view.result.current, displayed[4] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(0, 5).sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    view.unmount();
  });

  it("21. keyboard toggle anchors the row it selects (first keyboard selection can start a range)", async () => {
    await seed(9);
    const view = mount();
    await mountWith(view, 9);
    const displayed = displayedIds(view.result.current);

    act(() => {
      view.result.current.setIsSelectionMode(true);
      view.result.current.handleToggleSelection(displayed[4] ?? "");
    });
    expect(selectedArray(view.result.current)).toEqual([displayed[4]]);
    expect(view.result.current.selectionAnchorId).toBe(displayed[4]);

    click(view.result.current, displayed[1] ?? "", { shiftKey: true });

    expect(selectedArray(view.result.current)).toEqual(
      displayed.slice(1, 5).sort((a, b) => a.localeCompare(b)),
    );
    expect(view.result.current.selectionAnchorId).toBe(displayed[4]);
    view.unmount();
  });

  it("22. keyboard toggle OFF keeps the anchor on that row (Ctrl semantics)", async () => {
    await seed(9);
    const view = mount();
    await mountWith(view, 9);
    const displayed = displayedIds(view.result.current);

    // Two separate user actions: each one commits (and re-syncs the snapshot)
    // before the next input, exactly like real keyboard events.
    act(() => {
      view.result.current.handleEnableSelectionMode(displayed[0] ?? "");
    });
    act(() => {
      view.result.current.handleToggleSelection(displayed[0] ?? "");
    });

    expect(view.result.current.selectedIds.size).toBe(0);
    expect(view.result.current.selectionAnchorId).toBe(displayed[0]);
    expect(view.result.current.isSelectionMode).toBe(true);
    view.unmount();
  });
});
