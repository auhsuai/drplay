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
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  SOURCE3_ROOT_ID,
  SOURCE3_ROOT_NAME,
  source3EpisodeId,
  source3ServerFolderId,
  source3ShowFolderId,
} from "../utils/source3Root";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";
import { FAKE_TIMERS_TOFAKE, locateAndWait } from "./useLocateFile.testUtils";

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const source3ShowsGetMock = vi.hoisted(() => vi.fn());
const source3EpisodesToArrayMock = vi.hoisted(() => vi.fn());
const source3EpisodesWhereMock = vi.hoisted(() => vi.fn());
const source3EpisodesEqualsMock = vi.hoisted(() => vi.fn());
const captureErrorMock = vi.hoisted(() => vi.fn());
const showInfoToastMock = vi.hoisted(() => vi.fn());
const showErrorToastMock = vi.hoisted(() => vi.fn());

vi.mock("../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../db/db", () => ({
  db: {
    files: { get: vi.fn() },
    source3Shows: { get: source3ShowsGetMock },
    source3Episodes: { where: source3EpisodesWhereMock },
  },
}));

vi.mock("../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

vi.mock("../utils/simpleToast", () => ({
  showInfoToast: showInfoToastMock,
  showErrorToast: showErrorToastMock,
}));

vi.mock("react-i18next", () => {
  const t = (key: string, defaultValue?: unknown) =>
    typeof defaultValue === "string" ? defaultValue : key;
  return { useTranslation: () => ({ t }) };
});

const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const SERVER_KEY = "kk:vietsub";
const SHOW_FOLDER_ID = source3ShowFolderId(SHOW_ID);
const SERVER_FOLDER_ID = source3ServerFolderId(SHOW_ID, SERVER_KEY);
const EPISODE_SYNTHETIC_ID = source3EpisodeId(SHOW_ID, EPISODE_ID);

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
  source3ShowsGetMock.mockResolvedValue(undefined);
  source3EpisodesToArrayMock.mockResolvedValue([]);
  source3EpisodesEqualsMock.mockReturnValue({
    toArray: source3EpisodesToArrayMock,
  });
  source3EpisodesWhereMock.mockReturnValue({
    equals: source3EpisodesEqualsMock,
  });
  localStorage.clear();
  setHhpandaGateEnabled(true);
  useDriveStore.setState({
    rootFolders: [
      { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME, source: "source3" },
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

describe("useLocateFile — Rophim (source3) locate", () => {
  it("episode opens its server folder from detail.parentId and highlights the episode", async () => {
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_SYNTHETIC_ID,
      parentId: SERVER_FOLDER_ID,
      parentName: "KK - Vietsub (12 tập)",
    });

    expect(source3ShowsGetMock).toHaveBeenCalledWith([
      expect.any(String),
      SHOW_ID,
    ]);
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SERVER_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      "KK - Vietsub (12 tập)",
    );
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME },
      { id: SHOW_FOLDER_ID, name: "Dragon Ball" },
    ]);
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_SYNTHETIC_ID,
      folderId: SERVER_FOLDER_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(showInfoToastMock).not.toHaveBeenCalled();
  });

  it("episode in multi-root setup includes the virtual root in history", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "google-root", name: "My Drive" },
        { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME, source: "source3" },
      ],
    });
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_SYNTHETIC_ID,
      parentId: SERVER_FOLDER_ID,
      parentName: "KK - Vietsub (12 tập)",
    });

    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME },
      { id: SHOW_FOLDER_ID, name: "Dragon Ball" },
    ]);
  });

  it("episode without detail.parentId resolves the server folder from Dexie by episode id", async () => {
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    source3EpisodesToArrayMock.mockResolvedValue([
      {
        accountId: "default",
        showSlug: SHOW_ID,
        serverKey: "kk:long-tieng",
        epKey: "1",
        choices: [
          {
            id: EPISODE_ID,
            serverKey: "kk:long-tieng",
            serverLabel: "KK - Lồng Tiếng",
            kind: "hls",
            playable: true,
          },
        ],
      },
    ]);
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_SYNTHETIC_ID,
      parentName: "KK - Lồng Tiếng (12 tập)",
    });

    expect(source3EpisodesWhereMock).toHaveBeenCalledWith(
      "[accountId+showSlug]",
    );
    expect(source3EpisodesEqualsMock).toHaveBeenCalledWith([
      expect.any(String),
      SHOW_ID,
    ]);
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(
      source3ServerFolderId(SHOW_ID, "kk:long-tieng"),
    );
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      "KK - Lồng Tiếng (12 tập)",
    );
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_SYNTHETIC_ID,
      folderId: source3ServerFolderId(SHOW_ID, "kk:long-tieng"),
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(showInfoToastMock).not.toHaveBeenCalled();
  });

  it("episode with neither parentId nor Dexie server opens the show folder and shows a toast", async () => {
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    source3EpisodesToArrayMock.mockResolvedValue([]);
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_SYNTHETIC_ID,
      parentName: "KK - Vietsub (12 tập)",
    });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Dragon Ball");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME },
    ]);
    expect(showInfoToastMock).toHaveBeenCalledTimes(1);
    expect(showInfoToastMock).toHaveBeenCalledWith(
      "source3.locate_server_missing",
    );
    expect(showErrorToastMock).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: EPISODE_SYNTHETIC_ID,
      folderId: SHOW_FOLDER_ID,
    });
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it("episode logs and falls back to the show folder when the Dexie lookup throws", async () => {
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    source3EpisodesToArrayMock.mockRejectedValue(new Error("dexie down"));
    mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: EPISODE_SYNTHETIC_ID });

    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "useLocateFile" }),
    );
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(showInfoToastMock).toHaveBeenCalledWith(
      "source3.locate_server_missing",
    );
  });

  it("server folder locate keeps opening the show folder with the show title", async () => {
    source3ShowsGetMock.mockResolvedValue({
      accountId: "default",
      slug: SHOW_ID,
      title: "Dragon Ball",
    });
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: SERVER_FOLDER_ID });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SHOW_FOLDER_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Dragon Ball");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: SOURCE3_ROOT_ID, name: SOURCE3_ROOT_NAME },
    ]);
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: SERVER_FOLDER_ID,
      folderId: SHOW_FOLDER_ID,
    });
  });

  it("show folder locate keeps opening the Rophim root and highlights the show folder", async () => {
    const utils = mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: SHOW_FOLDER_ID });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(SOURCE3_ROOT_ID);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      SOURCE3_ROOT_NAME,
    );
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: SHOW_FOLDER_ID,
      folderId: SOURCE3_ROOT_ID,
    });
  });

  it("show folder locate already at the root only highlights without opening the show folder", async () => {
    const utils = mountLocate(SOURCE3_ROOT_ID);

    await locateAndWait({ fileId: SHOW_FOLDER_ID });

    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
    expect(setters.setCurrentFolderName).not.toHaveBeenCalled();
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: SHOW_FOLDER_ID,
      folderId: SOURCE3_ROOT_ID,
    });
  });

  it("show-name fallback never uses the synthetic source3-show folder id", async () => {
    source3ShowsGetMock.mockResolvedValue(undefined);
    source3EpisodesToArrayMock.mockResolvedValue([]);
    mountLocate("drive-elsewhere");

    await locateAndWait({
      fileId: EPISODE_SYNTHETIC_ID,
      parentId: SERVER_FOLDER_ID,
    });

    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(SHOW_ID);
    for (const call of setters.setCurrentFolderName.mock.calls) {
      expect(String(call[0])).not.toContain("source3-show:");
    }
    const historyCall = setters.setFolderHistory.mock.calls[0]?.[0] as Array<{
      id: string;
      name: string;
    }>;
    expect(historyCall).toContainEqual({ id: SHOW_FOLDER_ID, name: SHOW_ID });
    for (const entry of historyCall) {
      expect(entry.name).not.toContain("source3-show:");
    }
  });

  it("server folder locate falls back to the show id instead of the synthetic show folder id", async () => {
    source3ShowsGetMock.mockResolvedValue(undefined);
    mountLocate("drive-elsewhere");

    await locateAndWait({ fileId: SERVER_FOLDER_ID });

    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(SHOW_ID);
  });
});
