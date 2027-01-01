// @vitest-environment jsdom
import {
  ROOT_ID,
  makeFile,
  seed,
  seedOutOfIdOrder,
  mount,
  mountWith,
  displayedIds,
  selectedArray,
  click,
} from "./useDriveExplorerSelectionTestUtils";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { writeSearchSources } from "../utils/searchSources";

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
    writeSearchSources({ web: true, drive: true, telegram: false });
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
});
