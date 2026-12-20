// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import { useDriveStore } from "../../store/driveStore";
import { db, type DriveFile } from "../../db/db";
import { resetSearchWorkerState } from "../../search/search.worker";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../../utils/driveConstants";
import en from "../../locales/en/translation.json";
import type { DriveRemoteSearchState } from "../../hooks/useDriveRemoteSearch";

const ACCOUNT = "move-ui@drplay.test";
const ROOT_A = "root-a";
const FOLDER_MIME = "application/vnd.google-apps.folder";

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

const IDLE_REMOTE: DriveRemoteSearchState = {
  hits: [],
  status: "idle",
  hiddenCount: 0,
  incomplete: false,
};

const MODE_LABELS = {
  global: en.search.mode_global,
  recursive: en.search.mode_recursive,
  folder: en.search.mode_folder,
} as const;

function makeFile(
  id: string,
  name: string,
  opts: { isFolder?: boolean; parentId?: string } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  return {
    id,
    name,
    mimeType: isFolder ? FOLDER_MIME : "audio/mpeg",
    parentId: opts.parentId ?? ROOT_A,
    trashed: false,
    isFolder,
    modifiedTime: "2024-01-01T00:00:00.000Z",
    userEmail: ACCOUNT,
  };
}

function networkSearchResponse(files: unknown[]): void {
  mocks.remote.mockReturnValue({
    hits: files.map((file) => {
      const row = file as {
        id: string;
        name: string;
        isFolder: boolean;
        parentId?: string;
      };
      return {
        id: row.id,
        score: 0,
        name: row.name,
        isFolder: row.isFolder,
        title: row.name,
        artist: null,
        parentId: row.parentId ?? ROOT_A,
        mimeType: row.isFolder ? FOLDER_MIME : "audio/mpeg",
      };
    }),
    status: "success",
    hiddenCount: 0,
    incomplete: false,
  });
}

async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function renderMove(over: Record<string, unknown> = {}) {
  return render(
    <FolderSelectionScreen
      token="test-token"
      onSelectFolder={vi.fn()}
      initialFolderId={ROOT_A}
      initialFolderName="Root A"
      initialFolderHistory={[{ id: "root", name: "My Drive" }]}
      searchModesEnabled
      {...over}
    />,
  );
}

function searchInput(): HTMLInputElement {
  return screen.getByPlaceholderText<HTMLInputElement>(en.search_placeholder);
}

function modeTrigger(label: string): HTMLElement {
  return screen.getByRole("button", { name: label });
}

function getOpenMenu(): HTMLElement {
  const trigger = document.querySelector('[aria-expanded="true"]');
  expect(trigger).not.toBeNull();
  const menu = trigger?.nextElementSibling;
  expect(menu).toBeTruthy();
  return menu as HTMLElement;
}

function chooseMode(
  current: keyof typeof MODE_LABELS,
  next: keyof typeof MODE_LABELS,
): void {
  fireEvent.click(modeTrigger(MODE_LABELS[current]));
  fireEvent.click(
    within(getOpenMenu()).getByRole("button", { name: MODE_LABELS[next] }),
  );
}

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
    networkSearchResponse([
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

  it("Ctrl+D cycles global → recursive → folder → global from the search input, keeps the query and re-queries each scope", async () => {
    await db.files.bulkPut([
      makeFile(ROOT_A, "Alpha Root", { isFolder: true, parentId: "parent" }),
      makeFile("direct", "Alpha Direct", { isFolder: true, parentId: ROOT_A }),
      makeFile("deep", "Alpha Deep", { isFolder: true, parentId: "direct" }),
    ]);

    renderMove();
    const input = searchInput();
    input.focus();
    fireEvent.change(input, { target: { value: "alpha" } });
    await waitMs(300);
    expect(screen.getByText("Alpha Root")).not.toBeNull();

    // global -> recursive
    const firstCancelled = fireEvent.keyDown(input, {
      key: "d",
      ctrlKey: true,
    });
    expect(firstCancelled).toBe(false);
    expect(searchInput().value).toBe("alpha");
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.global }),
    ).toBeNull();
    await waitMs(300);
    expect(screen.queryByText("Alpha Root")).toBeNull();
    expect(screen.getByText("Alpha Direct")).not.toBeNull();
    expect(screen.getByText("Alpha Deep")).not.toBeNull();

    // recursive -> folder (Cmd+D, CapsLock-style uppercase key)
    const secondCancelled = fireEvent.keyDown(searchInput(), {
      key: "D",
      metaKey: true,
    });
    expect(secondCancelled).toBe(false);
    expect(searchInput().value).toBe("alpha");
    expect(modeTrigger(MODE_LABELS.folder)).toBeTruthy();
    await waitMs(300);
    expect(screen.getByText("Alpha Direct")).not.toBeNull();
    expect(screen.queryByText("Alpha Deep")).toBeNull();

    // folder -> global
    const thirdCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
    });
    expect(thirdCancelled).toBe(false);
    expect(searchInput().value).toBe("alpha");
    expect(modeTrigger(MODE_LABELS.global)).toBeTruthy();
    await waitMs(300);
    expect(screen.getByText("Alpha Root")).not.toBeNull();
  });

  it("Ctrl+D cycles while the mode menu is open, updating its aria-label/current row, and Escape only closes the menu", () => {
    const onCancel = vi.fn();
    renderMove({ onCancel });
    fireEvent.click(modeTrigger(MODE_LABELS.global));

    const notCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
    });
    expect(notCancelled).toBe(false);

    const openTrigger = document.querySelector('[aria-expanded="true"]');
    expect(openTrigger?.getAttribute("aria-label")).toBe(MODE_LABELS.recursive);
    const rows = within(getOpenMenu()).getAllByRole("button");
    expect(rows[1]?.querySelector(".lucide-check")).not.toBeNull();
    expect(rows[0]?.querySelector(".lucide-check")).toBeNull();
    expect(rows[2]?.querySelector(".lucide-check")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(internalMenuOpen()).toBe(false);
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();
  });

  it("Ctrl+D works outside editable focus, ignores repeat before preventDefault, and rejects modified/plain key presses", () => {
    renderMove({ onCancel: vi.fn() });
    const cancelButton = screen.getByRole("button", {
      name: en.folder_selection.cancel,
    });
    cancelButton.focus();
    expect(document.activeElement).toBe(cancelButton);

    const notCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
    });
    expect(notCancelled).toBe(false);
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();

    const repeatNotCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
      repeat: true,
    });
    expect(repeatNotCancelled).toBe(true);
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.folder }),
    ).toBeNull();

    for (const init of [
      { key: "D", ctrlKey: true, shiftKey: true },
      { key: "d", ctrlKey: true, altKey: true },
      { key: "d", altKey: true },
      { key: "d" },
    ]) {
      const ignoredNotCancelled = fireEvent.keyDown(window, init);
      expect(ignoredNotCancelled).toBe(true);
    }
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: MODE_LABELS.folder }),
    ).toBeNull();
  });

  it("Ctrl+D fires in the Move search input but stands down for other text-entry targets", () => {
    render(
      <>
        <FolderSelectionScreen
          token="test-token"
          onSelectFolder={vi.fn()}
          initialFolderId={ROOT_A}
          initialFolderName="Root A"
          initialFolderHistory={[{ id: "root", name: "My Drive" }]}
          searchModesEnabled
        />
        <input data-testid="foreign-input" type="text" />
        <textarea data-testid="foreign-textarea" />
        <div
          data-testid="foreign-editable"
          contentEditable
          suppressContentEditableWarning
        />
      </>,
    );

    const input = searchInput();
    input.focus();
    expect(document.activeElement).toBe(input);
    const allowedNotCancelled = fireEvent.keyDown(input, {
      key: "d",
      ctrlKey: true,
    });
    expect(allowedNotCancelled).toBe(false);
    expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();

    for (const id of [
      "foreign-input",
      "foreign-textarea",
      "foreign-editable",
    ]) {
      const el = screen.getByTestId(id);
      el.focus();
      expect(document.activeElement).toBe(el);
      const notCancelled = fireEvent.keyDown(el, {
        key: "d",
        ctrlKey: true,
      });
      expect(notCancelled).toBe(true);
      expect(modeTrigger(MODE_LABELS.recursive)).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: MODE_LABELS.folder }),
      ).toBeNull();
    }
  });

  it("legacy root picker (searchModesEnabled false or omitted) ignores Ctrl+D and keeps the browser default", () => {
    for (const searchModesEnabled of [false, undefined]) {
      const { unmount } = renderMove({ searchModesEnabled });
      const input = searchInput();
      input.focus();
      fireEvent.change(input, { target: { value: "alpha" } });
      const notCancelled = fireEvent.keyDown(input, {
        key: "d",
        ctrlKey: true,
      });
      expect(notCancelled).toBe(true);
      expect(input.value).toBe("alpha");
      expect(
        screen.queryByRole("button", { name: MODE_LABELS.global }),
      ).toBeNull();
      expect(document.querySelector(".lucide-search")).not.toBeNull();
      unmount();
    }
  });

  it("Ctrl+D listener is removed when the Move dialog unmounts", () => {
    const { unmount } = renderMove();
    unmount();
    const notCancelled = fireEvent.keyDown(window, {
      key: "d",
      ctrlKey: true,
    });
    expect(notCancelled).toBe(true);
  });

  function internalMenuOpen(): boolean {
    const trigger = document.querySelector('[aria-expanded="true"]');
    return trigger !== null;
  }
});

describe("FolderSelectionScreen Move search folder identity", () => {
  const ROOT_G = "root-google";
  const ROOT_S = "root-shared";

  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.metadataCache.clear();
    resetSearchWorkerState();
    vi.clearAllMocks();
    mocks.listFolderChildren.mockResolvedValue([]);
    mocks.getValidToken.mockResolvedValue("fresh-token");
    mocks.remote.mockReturnValue(IDLE_REMOTE);
    localStorage.setItem(USER_EMAIL_KEY, ACCOUNT);
    act(() => {
      useDriveStore.setState({ rootFolders: [] });
    });
    await db.files.bulkPut([
      makeFile(ROOT_G, "Root G", { isFolder: true, parentId: "parent" }),
      makeFile(ROOT_S, "Root S", { isFolder: true, parentId: "parent" }),
      makeFile("movie-g", "Movie", { isFolder: true, parentId: ROOT_G }),
      makeFile("movie-s", "Movie", { isFolder: true, parentId: ROOT_S }),
      makeFile("teresa-g", "Teresa", { isFolder: true, parentId: "movie-g" }),
      makeFile("teresa-s", "Teresa", { isFolder: true, parentId: "movie-s" }),
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: ROOT_G, name: "Root G", source: "google" },
          { id: ROOT_S, name: "Root S", source: "shared" },
        ],
      });
    });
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

  it.each([0, 1])(
    "same-name folder in two roots opens the matching root, not the current folder as parent (%i)",
    async (index) => {
      const onSelectFolder = vi.fn();
      renderMove({
        onSelectFolder,
        initialFolderId: ROOT_G,
        initialFolderName: "Root G",
        initialFolderHistory: [
          { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        ],
      });

      fireEvent.change(searchInput(), { target: { value: "teresa" } });
      await waitMs(300);
      const cards = screen.getAllByText("Teresa");
      expect(cards).toHaveLength(2);

      fireEvent.click(cards[index] as HTMLElement);

      // True ancestry is Root Folders / <real root> / Movie / Teresa.
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Movie" })).toBeTruthy();
      });
      const showsGoogleRoot = screen.queryByRole("button", { name: "Root G" });
      const showsSharedRoot = screen.queryByRole("button", { name: "Root S" });
      expect(showsGoogleRoot === null).not.toBe(showsSharedRoot === null);

      fireEvent.click(screen.getByText(en.folder_selection.choose_folder));
      expect(onSelectFolder).toHaveBeenCalledWith(
        showsGoogleRoot !== null ? "teresa-g" : "teresa-s",
      );
    },
  );

  it("clicking a folder from another root rebuilds the breadcrumb with its real root", async () => {
    await db.files.put(
      makeFile("unique-s", "Teresa Unique", {
        isFolder: true,
        parentId: "movie-s",
      }),
    );
    const onSelectFolder = vi.fn();
    renderMove({
      onSelectFolder,
      initialFolderId: ROOT_G,
      initialFolderName: "Root G",
      initialFolderHistory: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });

    fireEvent.change(searchInput(), { target: { value: "unique" } });
    await waitMs(300);
    fireEvent.click(screen.getByText("Teresa Unique"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Root S" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Movie" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Root G" })).toBeNull();
    fireEvent.click(screen.getByText(en.folder_selection.choose_folder));
    expect(onSelectFolder).toHaveBeenCalledWith("unique-s");
  });
});
