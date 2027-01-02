// @vitest-environment jsdom
import {
  enText,
  onCommit,
  onDone,
  onCancel,
  renderFlow,
  slotButtons,
  slotButton,
  missingSlotButton,
  chooseGoogleType,
  pickIntoSlot,
  settingsButton,
  enterEditMode,
  flowConfirmButton,
  openConfirmDialog,
  openSingleRootConfirmDialog,
  multiRoots,
  removeButtons,
  changeButtons,
  changeButton,
  addRootButton,
  requestRemoveFromRow,
  rowContainer,
} from "./testUtils";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { RootFolder } from "../../utils/rootFolders";
import { accountRootFoldersKey } from "../../utils/storageKeys";
import en from "../../locales/en/translation.json";

describe("RootFolderSetupFlow merged mode screen", () => {
  it("(10) first run is edit mode; Cancel shows only with onCancel and Escape cancels", () => {
    const { unmount } = renderFlow({ onCancel });
    expect(
      screen.queryByRole("button", { name: enText.edit_roots }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(2);
    unmount();

    renderFlow();
    expect(
      screen.queryByRole("button", { name: enText.edit_roots }),
    ).toBeNull();
    expect(addRootButton()).toBeTruthy();
    expect(screen.queryByRole("button", { name: enText.cancel })).toBeNull();
    expect(screen.queryByRole("button", { name: en.common.close })).toBeNull();
  });

  it("(11) view hides footer actions; edit multi shows Cancel + Confirm and Cancel calls onCancel", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    expect(screen.queryByRole("button", { name: enText.cancel })).toBeNull();
    expect(flowConfirmButton()).toBeNull();

    enterEditMode();
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(12) adding from first run appends root 1 and enters multi mode with Confirm", () => {
    renderFlow();

    const add = addRootButton();
    expect(add).toBeTruthy();
    expect((add as HTMLElement).textContent).toBe("");
    expect((add as HTMLElement).querySelector("svg")).not.toBeNull();
    expect((add as HTMLElement).firstElementChild?.className).toContain(
      "bg-amber-100",
    );
    expect((add as HTMLElement).className).toContain("w-12");
    expect((add as HTMLElement).className).toContain("h-12");
    expect((add as HTMLElement).parentElement?.className).toContain("ml-4");

    fireEvent.click(add as HTMLElement);
    chooseGoogleType();
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-start-at-drive-root"),
    ).toBe("true");
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-search-modes-enabled"),
    ).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "pick-id-1" }));

    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(slotButtons()).toHaveLength(1);
    expect(changeButtons()).toHaveLength(1);
    expect(removeButtons()).toHaveLength(0);
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(13) canceling the add picker changes nothing", () => {
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();

    fireEvent.click(addRootButton() as HTMLElement);
    chooseGoogleType();
    fireEvent.click(screen.getByRole("button", { name: "picker-cancel" }));

    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(slotButtons()).toHaveLength(1);
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(14) adding a duplicate root shows the alert and disables Confirm", () => {
    renderFlow({ currentRoots: [{ id: "id-1", name: "Alpha" }], onCancel });
    enterEditMode();

    fireEvent.click(addRootButton() as HTMLElement);
    chooseGoogleType();
    fireEvent.click(screen.getByRole("button", { name: "pick-id-1" }));

    expect(slotButtons()).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toBe(enText.roots_duplicate);
    expect(flowConfirmButton()).toBeDisabled();
    expect(removeButtons()).toHaveLength(2);
  });

  it("(15) replacing a row with a duplicate shows the alert and disables Confirm", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    pickIntoSlot(2, "id-1");

    expect(screen.getByRole("alert").textContent).toBe(enText.roots_duplicate);
    expect(flowConfirmButton()).toBeDisabled();

    pickIntoSlot(2, "id-2");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(flowConfirmButton()).toBeEnabled();
  });

  it("(16) adding a second root switches to multi mode and commits in order", async () => {
    renderFlow({ currentRoots: [{ id: "root-a", name: "Root A" }], onCancel });
    enterEditMode();

    fireEvent.click(addRootButton() as HTMLElement);
    chooseGoogleType();
    fireEvent.click(screen.getByRole("button", { name: "pick-id-2" }));

    expect(slotButtons()).toHaveLength(2);
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(removeButtons()).toHaveLength(2);
    expect(changeButtons()).toHaveLength(0);

    const dialog = openConfirmDialog();
    expect(
      within(dialog).getByText(
        "2 folders will become root locations in DrPlay.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      { id: "root-a", name: "Root A" },
      { id: "id-2", name: "Beta" },
    ]);
  });

  it("(17) the add tile is visible only in edit mode and is hidden at twenty roots", () => {
    renderFlow({ currentRoots: multiRoots(19), onCancel });
    expect(addRootButton()).toBeNull();
    enterEditMode();
    expect(addRootButton()).toBeTruthy();
    cleanup();

    renderFlow({ currentRoots: multiRoots(20), onCancel });
    enterEditMode();
    expect(addRootButton()).toBeNull();
    expect(slotButtons()).toHaveLength(20);
  });

  it("(17b) cross-account total cap: 12 + 8 hides the add tile, 11 + 8 allows adding the 20th", () => {
    localStorage.setItem(
      accountRootFoldersKey("telegram:42"),
      JSON.stringify(multiRoots(8)),
    );
    const current = (count: number): RootFolder[] =>
      multiRoots(count).map((root, index) => ({
        ...root,
        id: `existing-${String(index + 1)}`,
      }));

    renderFlow({ currentRoots: current(11), onCancel });
    enterEditMode();
    expect(addRootButton()).toBeTruthy();

    fireEvent.click(addRootButton() as HTMLElement);
    chooseGoogleType();
    fireEvent.click(screen.getByRole("button", { name: "pick-id-5" }));
    expect(slotButtons()).toHaveLength(12);
    expect(addRootButton()).toBeNull();
    cleanup();

    renderFlow({ currentRoots: current(12), onCancel });
    enterEditMode();
    expect(addRootButton()).toBeNull();
    expect(slotButtons()).toHaveLength(12);
  });

  it("(18) canceling the remove dialog keeps the root", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    const dialog = requestRemoveFromRow(0);
    expect(within(dialog).getByText(enText.remove_root_body)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.cancel }),
    );

    expect(
      screen.queryByRole("dialog", { name: enText.remove_root_title }),
    ).toBeNull();
    expect(slotButtons()).toHaveLength(2);
    expect(screen.getByText("Root 1")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(19) confirming a removal deletes the row, reindexes the rest and stays staged", () => {
    renderFlow({ currentRoots: multiRoots(3), onCancel });
    enterEditMode();

    const dialog = requestRemoveFromRow(1);
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    expect(
      screen.queryByRole("dialog", { name: enText.remove_root_title }),
    ).toBeNull();
    expect(slotButtons()).toHaveLength(2);
    expect(screen.getByText("Root 1")).toBeTruthy();
    expect(screen.getByText("Root 3")).toBeTruthy();
    expect(screen.queryByText("Root 2")).toBeNull();
    expect(slotButton(1)).toBeTruthy();
    expect(slotButton(2)).toBeTruthy();
    expect(missingSlotButton(3)).toBeNull();
    expect(settingsButton().getAttribute("aria-pressed")).toBe("true");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(20) deleting down to one root keeps edit mode and Confirm and uses the single-root copy", async () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    const deleteDialog = requestRemoveFromRow(0);
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: enText.confirm }),
    );

    expect(slotButtons()).toHaveLength(1);
    expect(screen.getByText("Root 2")).toBeTruthy();
    expect(removeButtons()).toHaveLength(0);
    expect(changeButtons()).toHaveLength(1);
    expect(flowConfirmButton()).toBeEnabled();
    expect(settingsButton().getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();

    const dialog = openSingleRootConfirmDialog();
    expect(
      screen.queryByRole("dialog", { name: enText.confirm_roots_title }),
    ).toBeNull();
    expect(within(dialog).getByText(enText.confirm_root_body)).toBeTruthy();
    expect(within(dialog).getByText(enText.confirm_root_title)).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );
    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([{ id: "id-2", name: "Root 2" }]);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("(21) after a 2 to 1 deletion the change trigger stages a slot replacement", async () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    const deleteDialog = requestRemoveFromRow(0);
    fireEvent.click(
      within(deleteDialog).getByRole("button", { name: enText.confirm }),
    );

    fireEvent.click(changeButton());
    chooseGoogleType();
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-start-at-drive-root"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "pick-id-3" }));

    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByText("Gamma")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();

    const dialog = openSingleRootConfirmDialog();
    expect(within(dialog).getByText(enText.confirm_root_body)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );
    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([{ id: "id-3", name: "Gamma" }]);
  });

  it("(22) the row lifts as one unit in edit mode and the red Minus travels with it", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    const row = rowContainer(1);
    const inner = row.firstElementChild as HTMLElement;
    expect(row.className).toContain("group");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("active:scale-[0.98]");

    const minus = removeButtons()[0] as HTMLElement;
    expect(minus.className).toContain("text-red-600");
    expect(row.contains(minus)).toBe(true);
    expect(inner.contains(minus)).toBe(true);
  });

  it("(23) Escape closes only the remove dialog", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    requestRemoveFromRow(0);
    fireEvent.keyDown(window, { key: "Escape" });

    expect(
      screen.queryByRole("dialog", { name: enText.remove_root_title }),
    ).toBeNull();
    expect(slotButtons()).toHaveLength(2);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("(24) Escape with no overlay open still cancels the setup", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
