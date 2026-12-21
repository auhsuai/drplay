// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useDriveStore } from "../../store/driveStore";
import { db } from "../../db/db";
import { resetSearchWorkerState } from "../../search/search.worker";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import en from "../../locales/en/translation.json";
import { ACCOUNT, ROOT_A, IDLE_REMOTE, MODE_LABELS, makeFile, networkSearchResponse, waitMs, renderMove, searchInput, modeTrigger, getOpenMenu, chooseMode, internalMenuOpen } from "./FolderSelectionScreen.moveSearch.testUtils";

const mocks = vi.hoisted(() => ({
  listFolderChildren: vi.fn(),
  getValidToken: vi.fn(),
  remote: vi.fn(),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("../../utils/drivePagination", () => ({
  listFolderChildren: mocks.listFolderChildren,
  searchFolders: vi.fn(),
}));
vi.mock("../../utils/apiClient", () => ({
  getValidToken: mocks.getValidToken,
  fetchWithAuth: vi.fn(),
}));
vi.mock("../../hooks/useDriveRemoteSearch", () => ({
  useDriveRemoteSearch: mocks.remote,
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));

describe("FolderSelectionScreen Move 3-mode search", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    vi.clearAllMocks();
    mocks.listFolderChildren.mockResolvedValue([]);
    mocks.getValidToken.mockResolvedValue("fresh-token");
    mocks.remote.mockReturnValue(IDLE_REMOTE);
    act(() => {
      useDriveStore.setState({
        rootFolders: [{ id: ROOT_A, name: "Root A" }],
      });
    });
    localStorage.setItem(USER_EMAIL_KEY, ACCOUNT);
  });

  afterEach(async () => {
    cleanup();
    await db.files.clear();
    await db.metadataCache.clear();
    localStorage.clear();
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
    resetSearchWorkerState();
  });

  it("shows the shared mode dropdown by default global with exact labels/order/icons, and legacy picker keeps the static magnifier", () => {
    const { unmount } = renderMove({ searchModesEnabled: false });
    expect(document.querySelector(".lucide-search")).not.toBeNull();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.global }),
    ).toBeNull();
    unmount();

    renderMove();
    const trigger = modeTrigger(MODE_LABELS.global);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".lucide-globe")).not.toBeNull();

    fireEvent.click(trigger);
    const rows = within(getOpenMenu()).getAllByRole("button");
    expect(rows.map((row) => row.textContent?.trim())).toEqual([
      MODE_LABELS.global,
      MODE_LABELS.recursive,
      MODE_LABELS.folder,
    ]);
  });

  it("global searches the configured library roots only, drops files, keeps query on mode switch and re-queries without retyping", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("global-hit", "Alpha Global", {
        isFolder: true,
        parentId: ROOT_A,
      }),
      makeFile("nested-hit", "Alpha Nested", {
        isFolder: true,
        parentId: "global-hit",
      }),
      makeFile("file-hit", "Alpha Song.mp3", {
        isFolder: false,
        parentId: ROOT_A,
      }),
      makeFile("outside-hit", "Alpha Outside", {
        isFolder: true,
        parentId: "elsewhere",
      }),
    ]);

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);

    expect(screen.getByText("Alpha Global")).not.toBeNull();
    expect(screen.getByText("Alpha Nested")).not.toBeNull();
    expect(screen.queryByText("Alpha Song")).toBeNull();
    expect(screen.queryByText("Alpha Outside")).toBeNull();

    chooseMode("global", "folder");
    expect(searchInput().value).toBe("alpha");
    await waitMs(300);

    expect(screen.getByText("Alpha Global")).not.toBeNull();
    expect(screen.queryByText("Alpha Nested")).toBeNull();
    expect(screen.queryByText("Alpha Song")).toBeNull();
  });

  it("nests child folders under their parent in unified search and keeps orphan top-level", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("alpha-parent", "Alpha Parent", {
        isFolder: true,
        parentId: ROOT_A,
      }),
      makeFile("alpha-child", "Alpha Child", {
        isFolder: true,
        parentId: "alpha-parent",
      }),
      makeFile("alpha-orphan", "Alpha Orphan", {
        isFolder: true,
        parentId: ROOT_A,
      }),
    ]);

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);

    const parentText = screen.getByText("Alpha Parent");
    const childText = screen.getByText("Alpha Child");
    const orphanText = screen.getByText("Alpha Orphan");
    const rowOf = (el: HTMLElement): HTMLElement | null =>
      el.closest<HTMLElement>("[data-folder-tree-row]");
    const childRow = rowOf(childText);
    const orphanRow = rowOf(orphanText);
    expect(childRow?.getAttribute("data-tree-depth")).toBe("1");
    expect(childRow?.querySelectorAll("[data-tree-guide]")).toHaveLength(1);
    expect(orphanRow?.getAttribute("data-tree-depth")).toBeNull();
    expect(orphanRow?.querySelectorAll("[data-tree-guide]")).toHaveLength(0);
    expect(
      parentText.compareDocumentPosition(childText) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("recursive and folder modes scope results and folder mode returns direct folders only", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Alpha Root", { isFolder: true, parentId: "parent" }),
      makeFile("direct", "Alpha Direct", { isFolder: true, parentId: ROOT_A }),
      makeFile("deep", "Alpha Deep", { isFolder: true, parentId: "direct" }),
    ]);

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);
    // Global includes the root folder itself.
    expect(screen.getByText("Alpha Root")).not.toBeNull();

    chooseMode("global", "recursive");
    expect(searchInput().value).toBe("alpha");
    await waitMs(300);
    expect(screen.queryByText("Alpha Root")).toBeNull();
    expect(screen.getByText("Alpha Direct")).not.toBeNull();
    expect(screen.getByText("Alpha Deep")).not.toBeNull();

    chooseMode("recursive", "folder");
    expect(searchInput().value).toBe("alpha");
    await waitMs(300);
    expect(screen.getByText("Alpha Direct")).not.toBeNull();
    expect(screen.queryByText("Alpha Deep")).toBeNull();
  });

  it("dedupes local/remote folders with local winning, filters remote files, and clear query keeps the mode", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("dup", "Alpha Local", { isFolder: true, parentId: ROOT_A }),
    ]);
    networkSearchResponse(mocks, [
      { id: "dup", name: "Alpha Remote Rename", isFolder: true },
      { id: "remote-only", name: "Alpha Remote Only", isFolder: true },
      { id: "remote-file", name: "Alpha Remote Song.mp3", isFolder: false },
    ]);

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);

    expect(screen.getAllByText("Alpha Local")).toHaveLength(1);
    expect(screen.queryByText("Alpha Remote Rename")).toBeNull();
    expect(screen.getByText("Alpha Remote Only")).not.toBeNull();
    expect(screen.queryByText("Alpha Remote Song")).toBeNull();

    chooseMode("global", "folder");
    await waitMs(50);
    fireEvent.click(
      screen.getByRole("button", { name: en.common.clear_search }),
    );
    expect(searchInput().value).toBe("");
    expect(modeTrigger(MODE_LABELS.folder)).toBeTruthy();
  });

  it("shows the search spinner while local or remote search is pending", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
    ]);
    mocks.remote.mockReturnValue({
      ...IDLE_REMOTE,
      status: "pending",
    });

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "zzz" } });

    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(
      screen.queryByText(en.folder_selection.no_matching_folders),
    ).toBeNull();

    await waitMs(300);
    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();
    expect(
      screen.queryByText(en.folder_selection.no_matching_folders),
    ).toBeNull();
  });

  it("shows the folder empty state only after the search settled with zero folders", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
    ]);

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "zzz" } });
    expect(
      screen.getByRole("status", { name: en.drive.searching }),
    ).toBeTruthy();

    await waitMs(300);

    expect(
      screen.getByText(en.folder_selection.no_matching_folders),
    ).not.toBeNull();
    expect(
      screen.queryByRole("status", { name: en.drive.searching }),
    ).toBeNull();
    expect(screen.queryByText(en.drive.no_folders)).toBeNull();
  });

  it("remote error does not blank local results and toasts the search error", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("local", "Alpha Local", { isFolder: true, parentId: ROOT_A }),
    ]);
    mocks.remote.mockReturnValue({
      ...IDLE_REMOTE,
      status: "error",
    });

    renderMove();
    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);

    expect(screen.getByText("Alpha Local")).not.toBeNull();
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      en.folder_selection.search_error,
    );
  });

  it("Escape and Backspace with the mode menu open affect only the menu; Ctrl+F still focuses and clears the search", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("child", "Child Folder", { isFolder: true, parentId: ROOT_A }),
    ]);
    mocks.listFolderChildren.mockResolvedValue([
      { id: "child", name: "Child Folder" },
    ]);
    const onCancel = vi.fn();
    renderMove({ onCancel });

    const input = searchInput();
    fireEvent.change(input, { target: { value: "alpha" } });
    await waitMs(300);

    // Open the mode menu and press Escape: only the menu closes.
    fireEvent.click(modeTrigger(MODE_LABELS.global));
    expect(internalMenuOpen()).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(internalMenuOpen()).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(searchInput().value).toBe("alpha");

    // Open the menu and press Backspace: no folder navigation / close.
    const callsBefore = mocks.listFolderChildren.mock.calls.length;
    fireEvent.click(modeTrigger(MODE_LABELS.global));
    fireEvent.keyDown(window, { key: "Backspace" });
    expect(internalMenuOpen()).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
    expect(mocks.listFolderChildren.mock.calls.length).toBe(callsBefore);

    // Close menu with Escape, then Backspace once behaves normally again.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(internalMenuOpen()).toBe(false);
    fireEvent.keyDown(window, { key: "Backspace" });
    await waitFor(() => {
      expect(mocks.listFolderChildren.mock.calls.length).toBeGreaterThan(
        callsBefore,
      );
    });

    // Ctrl+F focus/clear still works.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(document.activeElement).toBe(searchInput());
    fireEvent.change(searchInput(), { target: { value: "beta" } });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(searchInput().value).toBe("");
    expect(document.activeElement).not.toBe(searchInput());
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("clicking a result folder navigates into it and Choose folder returns the navigated destination", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Root A", { isFolder: true, parentId: "parent" }),
      makeFile("dest-child", "Alpha Dest", {
        isFolder: true,
        parentId: ROOT_A,
      }),
    ]);
    mocks.listFolderChildren.mockResolvedValue([
      { id: "dest-child", name: "Alpha Dest" },
    ]);
    const onSelectFolder = vi.fn();
    renderMove({ onSelectFolder });

    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);
    fireEvent.click(screen.getByText("Alpha Dest"));
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        "dest-child",
        expect.anything(),
      );
    });
    await waitMs(0);

    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));
    expect(onSelectFolder).toHaveBeenCalledWith("dest-child");
  });
});

