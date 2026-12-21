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
  IDLE_REMOTE,
  makeFile,
  waitMs,
  renderMove,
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
      makeFile(ROOT_S, "Root S", { isFolder: true, parentId: "parent" }),
      makeFile("movie-g", "Movie", { isFolder: true, parentId: ROOT_G }),
    ]);
    act(() => {
      useDriveStore.setState({
        rootFolders: [
          { id: ROOT_G, name: "Root G", source: "google" },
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

  it("clicking the Root Folders breadcrumb lists configured Drive roots without sending the virtual id to Drive", async () => {
    const onSelectFolder = vi.fn();
    mocks.listFolderChildren.mockImplementation(
      (_token: string, folderId: string) => {
        if (folderId === VIRTUAL_ROOT_ID) {
          return Promise.reject(
            new Error("Failed to list folder children (404)"),
          );
        }
        if (folderId === ROOT_S) {
          return Promise.resolve([
            { id: "shared-child", name: "Shared Child" },
          ]);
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
    expect(mocks.captureError).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "failed-to-fetch-folders",
        ) as unknown as string,
      }),
    );
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    // Telegram roots are not Drive destinations and must not be listed.
    expect(screen.queryByText("TG Root")).toBeNull();
    expect(screen.getByRole("button", { name: /Root S/ })).toBeTruthy();
    // The synthetic virtual node can never be chosen as a move destination.
    const chooseAtVirtualRoot = screen.getByRole<HTMLButtonElement>("button", {
      name: en.folder_selection.choose_folder,
    });
    expect(chooseAtVirtualRoot.disabled).toBe(true);

    // Drilling into a configured root still lists its real children and
    // returns the same selection shape.
    fireEvent.click(screen.getByRole("button", { name: /Root S/ }));
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_S,
        expect.anything(),
        "rk-shared",
      );
    });
    await waitMs(20);
    expect(screen.getByText("Shared Child")).toBeTruthy();
    const choose = screen.getByRole<HTMLButtonElement>("button", {
      name: en.folder_selection.choose_folder,
    });
    expect(choose.disabled).toBe(false);
    fireEvent.click(choose);
    expect(onSelectFolder).toHaveBeenCalledWith(ROOT_S);
  });

  it("Back from a real root to the virtual Root Folders entry never sends the virtual id to Drive", async () => {
    mocks.listFolderChildren.mockImplementation(
      (_token: string, folderId: string) => {
        if (folderId === VIRTUAL_ROOT_ID) {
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

    expect(
      mocks.listFolderChildren.mock.calls.map((call: unknown[]) => call[1]),
    ).not.toContain(VIRTUAL_ROOT_ID);
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Root S/ })).toBeTruthy();
  });

  it("bulk move picker with a Telegram primary root starts at the Drive root and never lists the Telegram id", async () => {
    writeScopedValue(ROOT_FOLDER_KEY, ROOT_TG, ACCOUNT, "test-root-write");
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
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
  });

  it("bulk move picker on a shared primary root sends the root resourceKey to listFolderChildren", async () => {
    writeScopedValue(ROOT_FOLDER_KEY, ROOT_S, ACCOUNT, "test-root-write");
    render(
      <FolderSelectionScreen
        token="test-token"
        onSelectFolder={vi.fn()}
        searchModesEnabled
      />,
    );
    await waitFor(() => {
      expect(mocks.listFolderChildren).toHaveBeenCalledWith(
        "fresh-token",
        ROOT_S,
        expect.anything(),
        "rk-shared",
      );
    });
  });
});
