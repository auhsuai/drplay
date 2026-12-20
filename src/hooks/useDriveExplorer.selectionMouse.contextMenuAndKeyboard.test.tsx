// @vitest-environment jsdom
import { ROOT_ID, seed, mount, mountWith, displayedIds, selectedArray, click } from "./useDriveExplorerSelectionTestUtils";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { resetSearchWorkerState } from "../search/search.worker";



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
