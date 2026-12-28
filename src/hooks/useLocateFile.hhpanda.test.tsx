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
import { renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import { useDriveStore } from "../store/driveStore";
import {
  HHPANDA_ROOT_ID,
  HHPANDA_ROOT_NAME,
  hhpandaEpisodeId,
  hhpandaShowFolderId,
} from "../utils/hhpandaRoot";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";
import { FAKE_TIMERS_TOFAKE, locateAndWait } from "./useLocateFile.testUtils";

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const filesGetMock = vi.hoisted(() => vi.fn());
const telegramTrackGetMock = vi.hoisted(() => vi.fn());
const telegramTopicGetMock = vi.hoisted(() => vi.fn());
const hhpandaShowsGetMock = vi.hoisted(() => vi.fn());
const captureErrorMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../db/db", () => ({
  db: {
    files: { get: filesGetMock },
    telegramTracks: { get: telegramTrackGetMock },
    telegramTopics: { get: telegramTopicGetMock },
    hhpandaShows: { get: hhpandaShowsGetMock },
  },
}));

vi.mock("../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

vi.mock("react-i18next", () => {
  const t = (key: string, defaultValue?: unknown) =>
    typeof defaultValue === "string" ? defaultValue : key;
  return { useTranslation: () => ({ t }) };
});

const SLUG = "tien-nghich";
const SHOW_FOLDER_ID = hhpandaShowFolderId(SLUG);
const EPISODE_ID = hhpandaEpisodeId(SLUG, "tap-1");

let setters: {
  setCurrentFolderId: Mock;
  setCurrentFolderName: Mock;
  setFolderHistory: Mock;
  setActiveTab: Mock;
  setIsLoadingTracks: Mock;
};
let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS_TOFAKE] });
  vi.clearAllMocks();
  hhpandaShowsGetMock.mockResolvedValue(undefined);
  localStorage.clear();
  setHhpandaGateEnabled(true);
  useDriveStore.setState({
    rootFolders: [
      { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
    ],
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
  useDriveStore.setState({ rootFolders: [] });
  vi.useRealTimers();
});

function mountLocate(currentFolderId: string) {
  const utils = renderHook(() =>
    useLocateFile(
      "tok",
      currentFolderId,
      setters.setCurrentFolderId,
      setters.setCurrentFolderName,
      setters.setFolderHistory,
      setters.setActiveTab,
      setters.setIsLoadingTracks,
    ),
  );
  unmountHook = utils.unmount;
  return utils;
}

describe("useLocateFile — HHPanda synthetic items", () => {
  it("episode from another folder opens its show folder and highlights the episode (no Drive API)", async () => {
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_ID,
      parentId: SHOW_FOLDER_ID,
      parentName: "Tiên Nghịch",
    });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Tiên Nghịch");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME },
    ]);
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_ID,
      folderId: SHOW_FOLDER_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(hhpandaShowsGetMock).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalledWith(true);
  });

  it("episode in multi-root setup builds [virtual, HHPanda] and resolves the show title from Dexie", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "google-root", name: "My Drive" },
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    hhpandaShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SLUG,
      title: "Tiên Nghịch",
    });
    mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: EPISODE_ID });

    expect(hhpandaShowsGetMock).toHaveBeenCalledWith([
      expect.any(String),
      SLUG,
    ]);
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Tiên Nghịch");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME },
    ]);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("episode falls back to the slug and logs when the show title lookup throws", async () => {
    hhpandaShowsGetMock.mockRejectedValue(new Error("dexie down"));
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: EPISODE_ID });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(SLUG);
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "useLocateFile" }),
    );
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_ID,
      folderId: SHOW_FOLDER_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("episode already in its show folder only highlights without navigating again", async () => {
    const utils = mountLocate(SHOW_FOLDER_ID);

    await locateAndWait({
      fileId: EPISODE_ID,
      parentId: SHOW_FOLDER_ID,
      parentName: "Tiên Nghịch",
    });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_ID,
      folderId: SHOW_FOLDER_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("show folder from elsewhere navigates to the HHPanda root and highlights the folder", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "google-root", name: "My Drive" },
        { id: HHPANDA_ROOT_ID, name: HHPANDA_ROOT_NAME, source: "hhpanda" },
      ],
    });
    const utils = mountLocate(SHOW_FOLDER_ID);

    await locateAndWait({ fileId: SHOW_FOLDER_ID });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(HHPANDA_ROOT_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      HHPANDA_ROOT_NAME,
    );
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
    ]);
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: SHOW_FOLDER_ID,
      folderId: HHPANDA_ROOT_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("show folder while at the HHPanda root only highlights", async () => {
    const utils = mountLocate(HHPANDA_ROOT_ID);

    await locateAndWait({ fileId: SHOW_FOLDER_ID });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: SHOW_FOLDER_ID,
      folderId: HHPANDA_ROOT_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("gate OFF ignores episode and show-folder locate without navigating or calling Drive", async () => {
    setHhpandaGateEnabled(false);
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: EPISODE_ID });
    await locateAndWait({ fileId: SHOW_FOLDER_ID });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(setters.setFolderHistory).not.toHaveBeenCalled();
    expect(setters.setActiveTab).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("malformed and non-locatable HHPanda ids are ignored safely", async () => {
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: HHPANDA_ROOT_ID });
    await locateAndWait({ fileId: "hhpanda-legacy" });
    await locateAndWait({ fileId: "hhpanda:bad" });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setActiveTab).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });
});
