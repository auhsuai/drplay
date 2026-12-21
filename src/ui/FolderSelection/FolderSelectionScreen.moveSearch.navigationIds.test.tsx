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
} from "@testing-library/react";
import { useDriveStore } from "../../store/driveStore";
import { db } from "../../db/db";
import { resetSearchWorkerState } from "../../search/search.worker";
import {
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../../utils/driveConstants";
import { ROOT_FOLDER_KEY, USER_EMAIL_KEY } from "../../utils/storageKeys";
import { writeScopedValue } from "../../utils/accountScopedStorage";
import { FolderSelectionScreen } from "./FolderSelectionScreen";
import en from "../../locales/en/translation.json";
import {
  ACCOUNT,
  FOLDER_MIME,
  IDLE_REMOTE,
  makeFile,
  waitMs,
  renderMove,
  searchInput,
} from "./FolderSelectionScreen.moveSearch.testUtils";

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

describe("FolderSelectionScreen move mode navigation folder ids", () => {
  const ROOT_G = "root-google";
  const ROOT_G2 = "root-google-2";
  const ROOT_S = "root-shared";
  const ROOT_TG = "telegram--1001";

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
    await db.files.bulkPut([
      makeFile(ROOT_G, "Root G", { isFolder: true, parentId: "parent" }),
      makeFile(ROOT_G2, "Root G2", { isFolder: true, parentId: "parent" }),
      makeFile(ROOT_S, "Root S", { isFolder: true, parentId: "parent" }),
      makeFile("movie-g", "Movie", { isFolder: true, parentId: ROOT_G }),
      makeFile("own-alpha", "Alpha Own", {
        isFolder: true,
        parentId: ROOT_G,
      }),
      makeFile("shared-alpha", "Alpha Shared", {
        isFolder: true,
        parentId: ROOT_S,
      }),
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: ROOT_G, name: "Root G", source: "google" },
          { id: ROOT_G2, name: "Root G2", source: "google" },
          {
            id: ROOT_S,
            name: "Root S",
            source: "shared",
            resourceKey: "rk-shared",
          },
          { id: ROOT_TG, name: "TG Root", source: "telegram" },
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

  it("clicking the Root Folders breadcrumb lists only own Google roots without sending the virtual id to Drive", async () => {
    const onSelectFolder = vi.fn();
    mocks.listFolderChildren.mockImplementation(
      (_token: string, folderId: string) => {
        if (folderId === VIRTUAL_ROOT_ID || folderId === ROOT_S) {
          return Promise.reject(
            new Error("Failed to list folder children (404)"),
          );
        }
        if (folderId === ROOT_G2) {
          return Promise.resolve([{ id: "own-child", name: "Own Child" }]);
        }
        return Promise.resolve([]);
      },
    );
    renderMove({
      onSelectFolder,
      initialFolderId: ROOT_G,
      initialFolderName: "Root G",
      initialFolderHistory: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });
    await waitMs(20);

    fireEvent.click(screen.getByRole("button", { name: VIRTUAL_ROOT_NAME }));
    await waitMs(20);

    const listedIds = mocks.listFolderChildren.mock.calls.map(
      (call: unknown[]) => call[1],
    );
    expect(listedIds).not.toContain(VIRTUAL_ROOT_ID);
    expect(listedIds).not.toContain(ROOT_S);
    expect(mocks.captureError).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "failed-to-fetch-folders",
        ) as unknown as string,
      }),
    );
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    // Move destinations are own Google roots only: shared and Telegram roots
    // must not be shown or selectable.
    expect(screen.queryByText("Root S")).toBeNull();
    expect(screen.queryByText("TG Root")).toBeNull();
    expect(screen.getByRole("button", { name: /Root G\b/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Root G2/ })).toBeTruthy();
    // The synthetic virtual node can never be chosen as a move destination.
    const chooseAtVirtualRoot = screen.getByRole<HTMLButtonElement>("button", {
      name: en.folder_selection.choose_folder,
    });
    expect(chooseAtVirtualRoot.disabled).toBe(true);

    // Drilling into an own Google root still lists its real children with
    // the unchanged 3-arg call and returns the same selection shape.
    fireEvent.click(screen.getByRole("button", { name: /Root G2/ }));
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_G2,
        expect.anything(),
      );
    });
    const g2Call = mocks.listFolderChildren.mock.calls.find(
      (call: unknown[]) => call[1] === ROOT_G2,
    );
    expect(g2Call).toHaveLength(3);
    await waitMs(20);
    expect(screen.getByText("Own Child")).toBeTruthy();
    const choose = screen.getByRole<HTMLButtonElement>("button", {
      name: en.folder_selection.choose_folder,
    });
    expect(choose.disabled).toBe(false);
    fireEvent.click(choose);
    expect(onSelectFolder).toHaveBeenCalledWith(ROOT_G2);
  });

  it("Back from an own Google root to the virtual Root Folders entry shows only own Google roots without sending the virtual id to Drive", async () => {
    mocks.listFolderChildren.mockImplementation(
      (_token: string, folderId: string) => {
        if (folderId === VIRTUAL_ROOT_ID || folderId === ROOT_S) {
          return Promise.reject(
            new Error("Failed to list folder children (404)"),
          );
        }
        return Promise.resolve([]);
      },
    );
    renderMove({
      initialFolderId: ROOT_G,
      initialFolderName: "Root G",
      initialFolderHistory: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });
    await waitMs(20);

    const backButton = screen
      .getAllByRole("button")
      .find((button) => (button.textContent ?? "") === "");
    if (backButton === undefined) throw new Error("expected back button");
    fireEvent.click(backButton);
    await waitMs(20);

    const listedIds = mocks.listFolderChildren.mock.calls.map(
      (call: unknown[]) => call[1],
    );
    expect(listedIds).not.toContain(VIRTUAL_ROOT_ID);
    expect(listedIds).not.toContain(ROOT_S);
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(screen.queryByText("Root S")).toBeNull();
    expect(screen.queryByText("TG Root")).toBeNull();
    expect(screen.getByRole("button", { name: /Root G2/ })).toBeTruthy();
  });

  it("bulk move picker with a Telegram primary root starts at the Drive root and never lists the Telegram id", async () => {
    writeScopedValue(ROOT_FOLDER_KEY, ROOT_TG, ACCOUNT, "test-root-write");
    const onSelectFolder = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        searchModesEnabled
      />,
    );
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_FOLDER_ID,
        expect.anything(),
      );
    });
    expect(
      mocks.listFolderChildren.mock.calls.map((call: unknown[]) => call[1]),
    ).not.toContain(ROOT_TG);
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    const choose = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>("button", {
        name: en.folder_selection.choose_folder,
      });
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(choose);
    expect(onSelectFolder).toHaveBeenCalledWith(ROOT_FOLDER_ID);
  });

  it("bulk move picker with a shared primary root starts at the Drive root and cannot select the shared root", async () => {
    writeScopedValue(ROOT_FOLDER_KEY, ROOT_S, ACCOUNT, "test-root-write");
    const onSelectFolder = vi.fn();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={onSelectFolder}
        searchModesEnabled
      />,
    );
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_FOLDER_ID,
        expect.anything(),
      );
    });
    expect(
      mocks.listFolderChildren.mock.calls.map((call: unknown[]) => call[1]),
    ).not.toContain(ROOT_S);
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    const choose = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>("button", {
        name: en.folder_selection.choose_folder,
      });
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(choose);
    expect(onSelectFolder).toHaveBeenCalledWith(ROOT_FOLDER_ID);
  });

  it("direct shared root initialFolderId is replaced by the Drive root and cannot be selected", async () => {
    const onSelectFolder = vi.fn();
    renderMove({
      onSelectFolder,
      initialFolderId: ROOT_S,
      initialFolderName: "Root S",
      initialFolderHistory: [],
    });
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_FOLDER_ID,
        expect.anything(),
      );
    });
    expect(
      mocks.listFolderChildren.mock.calls.map((call: unknown[]) => call[1]),
    ).not.toContain(ROOT_S);
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    const choose = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>("button", {
        name: en.folder_selection.choose_folder,
      });
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(choose);
    expect(onSelectFolder).toHaveBeenCalledWith(ROOT_FOLDER_ID);
  });

  it("a shared root in initialFolderHistory/move path falls back to the Drive root", async () => {
    renderMove({
      initialFolderId: "shared-child",
      initialFolderName: "Shared Child",
      initialFolderHistory: [
        { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
        { id: ROOT_S, name: "Root S" },
      ],
    });
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_FOLDER_ID,
        expect.anything(),
      );
    });
    const listedIds = mocks.listFolderChildren.mock.calls.map(
      (call: unknown[]) => call[1],
    );
    expect(listedIds).not.toContain("shared-child");
    expect(listedIds).not.toContain(ROOT_S);
    expect(screen.queryByText("Shared Child")).toBeNull();
  });

  it("move search excludes shared and Telegram roots and non-own-Drive hits", async () => {
    mocks.remote.mockReturnValue({
      hits: [
        {
          id: "remote-own",
          score: 0,
          name: "Alpha Remote Own",
          isFolder: true,
          title: "Alpha Remote Own",
          artist: null,
          parentId: ROOT_G,
          mimeType: FOLDER_MIME,
          sourceKind: "google",
        },
        {
          id: "remote-shared",
          score: 0,
          name: "Alpha Remote Shared",
          isFolder: true,
          title: "Alpha Remote Shared",
          artist: null,
          parentId: ROOT_S,
          mimeType: FOLDER_MIME,
          sourceKind: "shared",
        },
        {
          id: "remote-tg",
          score: 0,
          name: "Alpha Remote Telegram",
          isFolder: true,
          title: "Alpha Remote Telegram",
          artist: null,
          parentId: ROOT_TG,
          mimeType: FOLDER_MIME,
          sourceKind: "telegram",
        },
      ],
      status: "success",
      hiddenCount: 0,
      incomplete: false,
    });
    renderMove({
      initialFolderId: ROOT_G,
      initialFolderName: "Root G",
      initialFolderHistory: [{ id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME }],
    });
    await waitMs(20);

    fireEvent.change(searchInput(), { target: { value: "alpha" } });
    await waitMs(300);

    expect(screen.getByText("Alpha Own")).toBeTruthy();
    expect(screen.getByText("Alpha Remote Own")).toBeTruthy();
    expect(screen.queryByText("Alpha Shared")).toBeNull();
    expect(screen.queryByText("Alpha Remote Shared")).toBeNull();
    expect(screen.queryByText("Alpha Remote Telegram")).toBeNull();
    const lastRemoteCall =
      mocks.remote.mock.calls[mocks.remote.mock.calls.length - 1];
    const options = lastRemoteCall?.[1] as
      { rootIds?: readonly string[] } | undefined;
    expect(options?.rootIds).toContain(ROOT_G);
    expect(options?.rootIds).toContain(ROOT_G2);
    expect(options?.rootIds).not.toContain(ROOT_S);
    expect(options?.rootIds).not.toContain(ROOT_TG);
  });

  it("legacy non-move picker still allows browsing a shared root", async () => {
    await db.files.clear();
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        initialFolderId={ROOT_S}
        initialFolderName="Root S"
        initialFolderHistory={[]}
      />,
    );
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_S,
        expect.anything(),
      );
    });
  });
});
