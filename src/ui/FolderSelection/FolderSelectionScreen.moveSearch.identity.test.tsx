// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { useDriveStore } from "../../store/driveStore";
import { db } from "../../db/db";
import { resetSearchWorkerState } from "../../search/search.worker";
import { USER_EMAIL_KEY } from "../../utils/storageKeys";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../../utils/driveConstants";
import en from "../../locales/en/translation.json";
import {
  ACCOUNT,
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
          { id: ROOT_S, name: "Root S", source: "google" },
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
