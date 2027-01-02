// @vitest-environment jsdom
import {
  enText,
  onCommit,
  onDone,
  onCancel,
  renderFlow,
  slotButtons,
  slotButton,
  sourceTypePicker,
  chooseGoogleType,
  pickIntoSlot,
  settingsButton,
  footerActionGroup,
  enterEditMode,
  flowConfirmButton,
  openConfirmDialog,
  openSingleRootConfirmDialog,
  expectNoSetupControls,
  multiRoots,
  removeButtons,
  changeButtons,
  changeButton,
  addRootButton,
  removeDialogExists,
} from "./testUtils";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it } from "vitest";

describe("RootFolderSetupFlow merged mode screen", () => {
  it("(1) first run starts in edit mode; picking a folder returns to the list and Confirm commits", async () => {
    renderFlow();

    expect(
      screen.queryByRole("button", { name: enText.edit_roots }),
    ).toBeNull();
    expect(slotButtons()).toHaveLength(1);
    expect(screen.getByText(enText.choose_root_folder)).toBeTruthy();
    expect(removeButtons()).toHaveLength(0);
    expect(changeButtons()).toHaveLength(0);
    expect(addRootButton()).toBeTruthy();
    expect(flowConfirmButton()).toBeNull();
    expectNoSetupControls();

    fireEvent.click(slotButton(1));
    chooseGoogleType();
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-start-at-drive-root"),
    ).toBe("true");
    // Root pickers keep the legacy single-scope folder search.
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-search-modes-enabled"),
    ).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "pick-id-1" }));

    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    const dialog = openSingleRootConfirmDialog();
    expect(within(dialog).getByText(enText.confirm_root_body)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([{ id: "id-1", name: "Alpha" }]);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("(2) an existing multi-root config starts in view mode: static rows, no actions", () => {
    renderFlow({
      currentRoots: [
        { id: "root-a", name: "Root A" },
        { id: "root-b", name: "Root B" },
      ],
      onCancel,
    });

    expect(settingsButton().getAttribute("aria-pressed")).toBe("false");
    expect(settingsButton().className).toContain("h-10");
    expect(settingsButton().className).toContain("w-10");
    expect(footerActionGroup().className).toContain("min-h-10");
    expect(slotButtons()).toHaveLength(0);
    expect(screen.getByText("Root A")).toBeTruthy();
    expect(screen.getByText("Root B")).toBeTruthy();
    expect(removeButtons()).toHaveLength(0);
    expect(changeButtons()).toHaveLength(0);
    expect(addRootButton()).toBeNull();
    expect(flowConfirmButton()).toBeNull();
    expect(screen.queryByRole("button", { name: enText.cancel })).toBeNull();

    const row = screen.getAllByTestId("root-slot-row")[0] as HTMLElement;
    const inner = row.firstElementChild as HTMLElement;
    // View mode stays inert (no click/cursor/actions) but the inner visual
    // still lifts like a song card on hover; the row root is the stationary
    // hitbox.
    expect(row.className).toContain("group");
    expect(row.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("active:scale-[0.98]");

    fireEvent.click(screen.getByText("Root A"));
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(removeDialogExists()).toBe(false);
    expectNoSetupControls();
  });

  it("(3) the settings button turns edit mode on: rows clickable, minus per row, add tile, Confirm", () => {
    renderFlow({
      currentRoots: [
        { id: "root-a", name: "Root A" },
        { id: "root-b", name: "Root B" },
      ],
      onCancel,
    });

    enterEditMode();

    expect(settingsButton().getAttribute("aria-pressed")).toBe("true");
    expect(settingsButton().className).toContain("bg-brand-primary/10");
    expect(settingsButton().className).toContain("h-10");
    expect(settingsButton().className).toContain("w-10");
    expect(footerActionGroup().className).toContain("min-h-10");
    expect(slotButtons()).toHaveLength(2);
    expect(removeButtons()).toHaveLength(2);
    expect(changeButtons()).toHaveLength(0);
    expect(addRootButton()).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();

    fireEvent.click(slotButton(1));
    chooseGoogleType();
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-start-at-drive-root"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "pick-id-2" }));
    expect(screen.getByText("Beta")).toBeTruthy();

    // Toggle off: view mode hides actions and footer actions but keeps the
    // staged draft.
    enterEditMode();
    expect(settingsButton().getAttribute("aria-pressed")).toBe("false");
    expect(slotButtons()).toHaveLength(0);
    expect(removeButtons()).toHaveLength(0);
    expect(changeButtons()).toHaveLength(0);
    expect(addRootButton()).toBeNull();
    expect(flowConfirmButton()).toBeNull();
    expect(screen.queryByRole("button", { name: enText.cancel })).toBeNull();
    expect(screen.getByText("Beta")).toBeTruthy();

    // Toggle back on: the staged value is still there and footer actions return.
    enterEditMode();
    expect(settingsButton().getAttribute("aria-pressed")).toBe("true");
    expect(slotButtons()).toHaveLength(2);
    expect(removeButtons()).toHaveLength(2);
    expect(flowConfirmButton()).toBeEnabled();
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(4) a one-root view starts static; settings reveals Refresh and the pick stays staged until Confirm", async () => {
    renderFlow({
      currentRoots: [{ id: "root-1", name: "Only" }],
      onCancel,
    });

    expect(settingsButton().getAttribute("aria-pressed")).toBe("false");
    expect(slotButtons()).toHaveLength(0);
    expect(changeButtons()).toHaveLength(0);
    expect(removeButtons()).toHaveLength(0);
    expect(addRootButton()).toBeNull();
    expect(flowConfirmButton()).toBeNull();
    expect(screen.queryByRole("button", { name: enText.cancel })).toBeNull();
    expect(screen.getByText("Only")).toBeTruthy();

    fireEvent.click(screen.getByText("Only"));
    expect(screen.queryByTestId("picker-stub")).toBeNull();

    enterEditMode();

    expect(changeButtons()).toHaveLength(1);
    expect(removeButtons()).toHaveLength(0);
    expect(flowConfirmButton()).toBeEnabled();
    expect(screen.getByRole("button", { name: enText.cancel })).toBeTruthy();
    expect(addRootButton()).toBeTruthy();

    // Row click and Refresh both go through the source type picker to the
    // same staged slot picker.
    fireEvent.click(slotButton(1));
    expect(sourceTypePicker()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enText.cancel }));
    expect(sourceTypePicker()).toBeNull();
    expect(screen.getByText("Only")).toBeTruthy();
    fireEvent.click(slotButton(1));
    chooseGoogleType();
    expect(screen.getByTestId("picker-stub")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "picker-cancel" }));
    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByText("Only")).toBeTruthy();

    fireEvent.click(changeButton());
    chooseGoogleType();
    expect(
      screen
        .getByTestId("picker-stub")
        .getAttribute("data-start-at-drive-root"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "pick-id-2" }));

    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(flowConfirmButton()).toBeEnabled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    const dialog = openSingleRootConfirmDialog();
    expect(within(dialog).getByText(enText.confirm_root_body)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([{ id: "id-2", name: "Beta" }]);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("(5) row replacements follow click order and commit ordered Folder 1..N", async () => {
    renderFlow({ currentRoots: multiRoots(3), onCancel });
    enterEditMode();

    pickIntoSlot(3, "id-3");
    pickIntoSlot(1, "id-1");
    pickIntoSlot(2, "id-2");

    expect(screen.getByText("Gamma")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();

    const dialog = openConfirmDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      { id: "id-1", name: "Alpha" },
      { id: "id-2", name: "Beta" },
      { id: "id-3", name: "Gamma" },
    ]);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("(6) canceling a slot picker returns to edit mode and keeps other selections", () => {
    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    pickIntoSlot(1, "id-1");
    fireEvent.click(slotButton(2));
    chooseGoogleType();
    fireEvent.click(screen.getByRole("button", { name: "picker-cancel" }));

    expect(screen.queryByTestId("picker-stub")).toBeNull();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Root 2")).toBeTruthy();
    expect(settingsButton().getAttribute("aria-pressed")).toBe("true");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("(7) the confirm modal shows the dynamic count and Cancel/Escape keep the draft", () => {
    for (const total of [2, 3, 5]) {
      renderFlow({ currentRoots: multiRoots(total), onCancel });
      enterEditMode();

      const dialog = openConfirmDialog();
      expect(
        within(dialog).getByText(
          `${String(total)} folders will become root locations in DrPlay.`,
        ),
      ).toBeTruthy();

      fireEvent.click(
        within(dialog).getByRole("button", { name: enText.cancel }),
      );
      expect(screen.getByText("Root 1")).toBeTruthy();
      expect(onCommit).not.toHaveBeenCalled();

      openConfirmDialog();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.queryByRole("dialog", { name: enText.confirm_roots_title }),
      ).toBeNull();
      expect(screen.getByText("Root 1")).toBeTruthy();
      expect(flowConfirmButton()).toBeEnabled();
      expect(onCommit).not.toHaveBeenCalled();

      cleanup();
    }
  });

  it("(8) Confirm commits the ordered draft exactly once", async () => {
    renderFlow({
      currentRoots: [
        { id: "id-1", name: "Alpha" },
        { id: "id-2", name: "Beta" },
      ],
      onCancel,
    });
    enterEditMode();

    const dialog = openConfirmDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: enText.confirm }),
    );

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledTimes(1);
    });
    expect(onCommit).toHaveBeenCalledWith([
      { id: "id-1", name: "Alpha" },
      { id: "id-2", name: "Beta" },
    ]);
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });

  it("(9) a failed commit keeps the modal open, reports it and blocks double submits", async () => {
    let resolveCommit: (value: boolean) => void = () => {};
    onCommit.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCommit = resolve;
        }),
    );

    renderFlow({ currentRoots: multiRoots(2), onCancel });
    enterEditMode();

    const dialog = openConfirmDialog();
    const modalConfirm = within(dialog).getByRole("button", {
      name: enText.confirm,
    });
    fireEvent.click(modalConfirm);
    fireEvent.click(modalConfirm);
    expect(onCommit).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCommit(false);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        enText.roots_commit_failed,
      );
    });
    expect(onDone).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: enText.confirm_roots_title }),
    ).toBeTruthy();
  });
});

describe("Add-root tile hover hitbox (stationary button, inner lift)", () => {
  it("button hitbox stays put; inner visual lifts on hover", () => {
    renderFlow({
      currentRoots: [{ id: "root-a", name: "Root A" }],
      onCancel,
    });
    enterEditMode();

    const button = addRootButton() as HTMLElement;
    const inner = button.firstElementChild as HTMLElement | null;
    expect(button.className).toContain("group");
    expect(button.className).toContain("focus:ring-2");
    expect(button.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner).not.toBeNull();
    expect(inner?.className).toContain("group-hover:-translate-y-1");
    expect(inner?.className).toContain("hover:shadow-md");
    expect(inner?.className).toContain("transition-all");
    expect(inner?.className).toContain("duration-300");
    expect(inner?.className).toContain("bg-amber-100");
  });
});
