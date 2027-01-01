// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import type { DriveFile } from "../db/db";
import type { TabKey } from "../utils/driveConstants";
import { useDriveStore } from "../store/driveStore";
import {
  peekLocateReturnContext,
  registerLocateReturnViewProvider,
  registerLocateSourceScrollProvider,
  resetLocateReturnState,
} from "../utils/locateReturn";
import {
  TOKEN,
  apiResp,
  flushAsyncWork,
  locateAndWait,
} from "./useLocateFile.testUtils";

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const filesGetMock = vi.hoisted(() => vi.fn());
const telegramTrackGetMock = vi.hoisted(() => vi.fn());
const telegramTopicGetMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../db/db", () => ({
  db: {
    files: { get: filesGetMock },
    telegramTracks: { get: telegramTrackGetMock },
    telegramTopics: { get: telegramTopicGetMock },
  },
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("react-i18next", () => {
  const t = (key: string, defaultValue?: unknown) =>
    typeof defaultValue === "string" ? defaultValue : key;
  return { useTranslation: () => ({ t }) };
});

let setters: {
  setCurrentFolderId: Mock;
  setCurrentFolderName: Mock;
  setFolderHistory: Mock;
  setActiveTab: Mock;
  setIsLoadingTracks: Mock;
};
let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  telegramTrackGetMock.mockResolvedValue(undefined);
  telegramTopicGetMock.mockResolvedValue(undefined);
  localStorage.clear();
  resetLocateReturnState();
  useDriveStore.setState({
    rootFolders: [],
    currentFolderId: "source-folder",
    currentFolderName: "Source",
    folderHistory: [{ id: "root", name: "My Drive" }],
    sortOption: "name_natural",
    myDriveScroll: null,
  });
  setters = {
    setCurrentFolderId: vi.fn(),
    setCurrentFolderName: vi.fn(),
    setFolderHistory: vi.fn(),
    setActiveTab: vi.fn(),
    setIsLoadingTracks: vi.fn(),
  };
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  resetLocateReturnState();
});

function mountLocate(
  token: string | null,
  folderId: string,
  activeTab: TabKey = "My Drive",
) {
  const utils = renderHook(
    ({ currentFolderId, tab }: { currentFolderId: string; tab: TabKey }) =>
      useLocateFile(
        token,
        currentFolderId,
        setters.setCurrentFolderId,
        setters.setCurrentFolderName,
        setters.setFolderHistory,
        setters.setActiveTab,
        setters.setIsLoadingTracks,
        tab,
      ),
    { initialProps: { currentFolderId: folderId, tab: activeTab } },
  );
  unmountHook = utils.unmount;
  return utils;
}

function seedDb(map: Record<string, Partial<DriveFile> | undefined>) {
  filesGetMock.mockImplementation((key: unknown) => {
    const id = Array.isArray(key)
      ? (key[key.length - 1] as string)
      : (key as string);
    return Promise.resolve(map[id]);
  });
}

describe("useLocateFile — locate return context capture (slice 4.3)", () => {
  it("captures active tab, nav state and the live My Drive view on a successful locate", async () => {
    const unregister = registerLocateReturnViewProvider(() => ({
      folderId: "source-folder",
      page: 3,
      searchQuery: "hello",
      sortOption: "name_natural",
      selectedIds: ["id1", "id2"],
      isSelectionMode: false,
      selectionAnchorId: "id1",
      focusedItemId: "id2",
      scrollOffset: 450,
    }));
    seedDb({
      "dest-a": { id: "dest-a", name: "Dest A", parentId: "root" },
    });
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: ["dest-a"] }));
    const view = mountLocate(TOKEN, "source-folder", "Home");

    await locateAndWait({ fileId: "fa" });

    const context = peekLocateReturnContext();
    expect(context).not.toBeNull();
    expect(context?.activeTab).toBe("Home");
    expect(context?.currentFolderId).toBe("source-folder");
    expect(context?.currentFolderName).toBe("Source");
    expect(context?.folderHistory).toEqual([{ id: "root", name: "My Drive" }]);
    expect(context?.sortOption).toBe("name_natural");
    expect(context?.myDrive).not.toBeNull();
    expect(context?.myDrive).toMatchObject({
      folderId: "source-folder",
      page: 3,
      searchQuery: "hello",
      sortOption: "name_natural",
      selectedIds: ["id1", "id2"],
      isSelectionMode: false,
      selectionAnchorId: "id1",
      focusedItemId: "id2",
      scrollOffset: 450,
    });
    expect(typeof context?.myDrive?.restoreId).toBe("number");
    expect(view.result.current.highlightedFileId?.id).toBe("fa");
    unregister();
  });

  it("omits the My Drive view when the locate starts from another tab", async () => {
    seedDb({
      "dest-a": { id: "dest-a", name: "Dest A", parentId: "root" },
    });
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: ["dest-a"] }));
    mountLocate(TOKEN, "source-folder", "Home");

    await locateAndWait({ fileId: "fa" });

    const context = peekLocateReturnContext();
    expect(context?.activeTab).toBe("Home");
    expect(context?.myDrive).toBeNull();
  });

  it("captures the source tab scroll offset for remounting tabs (Liked/Playlist)", async () => {
    const unregister = registerLocateSourceScrollProvider("Liked", () => 140);
    seedDb({
      "dest-a": { id: "dest-a", name: "Dest A", parentId: "root" },
    });
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: ["dest-a"] }));
    mountLocate(TOKEN, "source-folder", "Liked");

    await locateAndWait({ fileId: "fa" });

    const context = peekLocateReturnContext();
    expect(context?.activeTab).toBe("Liked");
    expect(context?.sourceScrollTop).toBe(140);
    expect(context?.myDrive).toBeNull();
    unregister();
  });

  it("does not capture a context for a Sports no-op locate", async () => {
    mountLocate(TOKEN, "source-folder", "My Drive");

    await locateAndWait({ fileId: "sports-match:m1" });

    expect(peekLocateReturnContext()).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("does not capture a context when the Drive locate fails (no parent)", async () => {
    seedDb({});
    fetchWithAuthMock.mockResolvedValue(apiResp({}, false));
    mountLocate(TOKEN, "source-folder", "Home");

    await locateAndWait({ fileId: "missing" });

    expect(peekLocateReturnContext()).toBeNull();
  });

  it("a second successful locate replaces the previous context", async () => {
    seedDb({
      "dest-a": { id: "dest-a", name: "Dest A", parentId: "root" },
      "dest-b": { id: "dest-b", name: "Dest B", parentId: "root" },
    });
    fetchWithAuthMock.mockImplementation((url: unknown) => {
      const text = String(url);
      if (text.includes("/fa?")) {
        return Promise.resolve(apiResp({ parents: ["dest-a"] }));
      }
      return Promise.resolve(apiResp({ parents: ["dest-b"] }));
    });
    const view = mountLocate(TOKEN, "source-folder", "Home");

    await locateAndWait({ fileId: "fa" });
    expect(peekLocateReturnContext()?.currentFolderId).toBe("source-folder");

    // Simulate the app having navigated to the first destination (and a
    // manual switch to My Drive): the next locate's origin is THIS state.
    act(() => {
      useDriveStore.setState({
        currentFolderId: "dest-a",
        currentFolderName: "Dest A",
        folderHistory: [{ id: "root", name: "My Drive" }],
      });
    });
    view.rerender({ currentFolderId: "dest-a", tab: "My Drive" });

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("locate-file", { detail: { fileId: "fb" } }),
      );
      await flushAsyncWork();
    });

    const context = peekLocateReturnContext();
    expect(context?.currentFolderId).toBe("dest-a");
    expect(context?.currentFolderName).toBe("Dest A");
    expect(context?.activeTab).toBe("My Drive");
  });
});
