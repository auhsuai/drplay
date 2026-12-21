// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import { useDriveStore } from "../../store/driveStore";
import { db } from "../../db/db";
import { resetSearchWorkerState } from "../../search/search.worker";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import en from "../../locales/en/translation.json";
import { ACCOUNT, ROOT_A, IDLE_REMOTE, MODE_LABELS, makeFile, waitMs, renderMove, searchInput, modeTrigger, getOpenMenu, internalMenuOpen } from "./FolderSelectionScreen.moveSearch.testUtils";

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
});

