// @vitest-environment jsdom
import { makeExplorerState, baseProps, __hoisted } from "./searchSortTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MainContent } from "./index";
const { useDriveExplorerMock } = __hoisted();

// Ctrl+D (Cmd+D on macOS) CYCLES the search scope without the mouse:
// global → recursive → folder → global (the same order as the toolbar
// dropdown, S3). It mirrors the dropdown's semantics (explorer.setSearchMode
// with the next mode) and stays available while the caret is in the search
// input (the main use case), while other editable targets and auto-repeat
// presses stand it down. The shared overlay guard (modal/menu open) still
// stands the whole handler down.
describe("MainContent Ctrl+D toggles search scope", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("Ctrl+D in global mode switches to recursive and prevents the browser default", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    const notCancelled = fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    // dispatchEvent returns false when preventDefault() was honoured.
    expect(notCancelled).toBe(false);
    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
    expect(explorer.setSearchMode).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+D in recursive mode advances to folder (third mode, not back to global)", () => {
    const explorer = makeExplorerState({
      searchQuery: "song",
      searchMode: "recursive",
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("folder");
    expect(explorer.setSearchMode).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+D in folder mode wraps back to global", () => {
    const explorer = makeExplorerState({
      searchQuery: "song",
      searchMode: "folder",
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("global");
    expect(explorer.setSearchMode).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+D completes the full rotation global → recursive → folder → global", () => {
    // The chord is stateless: it derives the next mode from the explorer's
    // CURRENT mode, so replaying the three real states pins the whole cycle.
    // MainContent is React.memo'd, so we remount instead of rerendering with
    // an identical props object (which memo would skip).
    const globalExplorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(globalExplorer);
    const first = render(<MainContent {...baseProps} />);

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(globalExplorer.setSearchMode).toHaveBeenLastCalledWith("recursive");
    first.unmount();

    const recursiveExplorer = makeExplorerState({
      searchQuery: "song",
      searchMode: "recursive",
    });
    useDriveExplorerMock.mockReturnValue(recursiveExplorer);
    render(<MainContent {...baseProps} />);
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(recursiveExplorer.setSearchMode).toHaveBeenLastCalledWith("folder");
    cleanup();

    const folderExplorer = makeExplorerState({
      searchQuery: "song",
      searchMode: "folder",
    });
    useDriveExplorerMock.mockReturnValue(folderExplorer);
    render(<MainContent {...baseProps} />);
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(folderExplorer.setSearchMode).toHaveBeenLastCalledWith("global");
  });

  it("Ctrl+D fires while the caret is inside the search input (no editable guard)", () => {
    const explorer = makeExplorerState({ searchQuery: "son" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    const searchInput = screen.getByPlaceholderText("omnibox.placeholder");
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    fireEvent.keyDown(searchInput, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
    expect(explorer.setSearchQuery).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(searchInput);
  });

  it("Ctrl+Shift+D and Ctrl+Alt+D do NOT toggle the search scope", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.keyDown(window, { key: "D", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true, altKey: true });

    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });

  it("Ctrl+D stands down while an overlay (new-folder modal) owns the keyboard", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.click(screen.getByText("drive.new_folder"));
    expect(
      screen.getByPlaceholderText("drive.folder_name_placeholder"),
    ).toBeTruthy();

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });

  it("Cmd+D toggles too, and keeps the query and the search-input focus", () => {
    const explorer = makeExplorerState({ searchQuery: "son" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    const searchInput = screen.getByPlaceholderText("omnibox.placeholder");
    searchInput.focus();

    fireEvent.keyDown(searchInput, { key: "d", metaKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
    expect(explorer.setSearchQuery).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(searchInput);
  });

  it("Ctrl+D fires when focus is NOT in an editable field", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    // Focus sits on a toolbar button (not editable) — the chord still works.
    screen.getByRole("button", { name: "drive.new_folder" }).focus();

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
  });

  it("Ctrl+D does NOT toggle from ANOTHER input / a textarea / a contenteditable", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(
      <div>
        <MainContent {...baseProps} />
        <input data-testid="foreign-input" type="text" />
        <textarea data-testid="foreign-textarea" />
        <div
          data-testid="foreign-editable"
          contentEditable
          suppressContentEditableWarning
        />
      </div>,
    );

    for (const id of [
      "foreign-input",
      "foreign-textarea",
      "foreign-editable",
    ]) {
      const el = screen.getByTestId(id);
      el.focus();
      expect(document.activeElement).toBe(el);
      fireEvent.keyDown(el, { key: "d", ctrlKey: true });
    }

    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });

  it("auto-repeat (held chord) does not flip the scope repeatedly", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    // The browser fires one non-repeat keydown, then repeats while held.
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true, repeat: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true, repeat: true });

    expect(explorer.setSearchMode).toHaveBeenCalledTimes(1);
    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
  });

  it("a repeat press does NOT preventDefault (the browser default survives)", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    const notCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
      repeat: true,
    });

    // dispatchEvent returns true when nothing called preventDefault().
    expect(notCancelled).toBe(true);
    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });
});

// Selection mode is scoped to one result set: flipping the search scope there
// would leave selectedIds pointing at items the next result set no longer
// shows, so a follow-up bulk delete/move would address invisible ids. The
// chord is swallowed (no bookmark dialog) but the scope must not move.
describe("MainContent Ctrl+D stands down while selection mode is active", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("Ctrl+D in selection mode: no toggle, browser default prevented, selection untouched", () => {
    const setSelectedIds = vi.fn();
    const setIsSelectionMode = vi.fn();
    const explorer = makeExplorerState({
      searchQuery: "song",
      isSelectionMode: true,
      selectedIds: new Set(["id0"]),
      setSelectedIds,
      setIsSelectionMode,
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    const notCancelled = fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(notCancelled).toBe(false);
    expect(explorer.setSearchMode).not.toHaveBeenCalled();
    expect(setSelectedIds).not.toHaveBeenCalled();
    expect(setIsSelectionMode).not.toHaveBeenCalled();
  });

  it("Cmd+D in selection mode: also a no-op with preventDefault", () => {
    const explorer = makeExplorerState({
      searchQuery: "song",
      isSelectionMode: true,
      selectedIds: new Set(["id0"]),
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    const notCancelled = fireEvent.keyDown(window, { key: "d", metaKey: true });

    expect(notCancelled).toBe(false);
    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });

  it("selection off (regression): Ctrl+D still toggles the scope", () => {
    const explorer = makeExplorerState({ searchQuery: "song" });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);

    fireEvent.keyDown(window, { key: "d", ctrlKey: true });

    expect(explorer.setSearchMode).toHaveBeenCalledWith("recursive");
  });

  it("selection mode guard also stands down when focus sits on a toolbar button", () => {
    const explorer = makeExplorerState({
      searchQuery: "song",
      isSelectionMode: true,
      selectedIds: new Set(["id0"]),
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    // Selection mode replaces the toolbar with the selection bar, so the
    // focused control there is the exit button (not editable).
    screen.getByRole("button", { name: "common.exit_selection" }).focus();

    const notCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
    });

    expect(notCancelled).toBe(false);
    expect(explorer.setSearchMode).not.toHaveBeenCalled();
  });
});
