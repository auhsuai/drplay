// @vitest-environment jsdom
import { ROOT_ID, seed, seedOutOfIdOrder, mount, mountWith, displayedIds, selectedArray, click } from "./useDriveExplorerSelectionTestUtils";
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
});
