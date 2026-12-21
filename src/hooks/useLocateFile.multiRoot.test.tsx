// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import type { DriveFile } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { VIRTUAL_ROOT_ID, VIRTUAL_ROOT_NAME } from "../utils/driveConstants";
import { ROOT_FOLDER_KEY } from "../utils/storageKeys";
import { telegramTopicFolderId } from "../utils/telegramTrackMapping";
import { TOKEN, FAKE_TIMERS_TOFAKE, locateAndWait, apiResp } from "./useLocateFile.testUtils";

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

const mockedFetch = fetchWithAuthMock;
const filesGet = filesGetMock;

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
  telegramTrackGetMock.mockResolvedValue(undefined);
  telegramTopicGetMock.mockResolvedValue(undefined);
  localStorage.clear();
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
  vi.useRealTimers();
});

function mountLocate(token: string | null, currentFolderId: string) {
  const utils = renderHook(() =>
    useLocateFile(
      token,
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

function seedDb(map: Record<string, Partial<DriveFile> | undefined>) {
  filesGet.mockImplementation((key: unknown) => {
    // Compound PK (schema v10): production calls get([userEmail, id]).
    // Match by the trailing id so the id→row mapping above stays authoritative.
    const id = Array.isArray(key)
      ? (key[key.length - 1] as string)
      : (key as string);
    return Promise.resolve(map[id]);
  });
}

describe("useLocateFile multi-root (virtual root)", () => {
  const ROOT_A = "locate-root-A";
  const ROOT_B = "locate-root-B";

  beforeEach(() => {
    localStorage.setItem(ROOT_FOLDER_KEY, ROOT_A);
    useDriveStore.setState({
      rootFolders: [
        { id: ROOT_A, name: "Root A" },
        { id: ROOT_B, name: "Root B" },
      ],
    });
  });

  afterEach(() => {
    useDriveStore.setState({ rootFolders: [] });
  });

  it("locates a file inside root B and rebuilds [virtual, Root B]", async () => {
    seedDb({
      "locate-file-b": {
        id: "locate-file-b",
        name: "File B",
        parentId: "locate-folder-b1",
      },
      "locate-folder-b1": {
        id: "locate-folder-b1",
        name: "Folder B1",
        parentId: ROOT_B,
      },
    });
    mockedFetch.mockResolvedValue(apiResp({ parents: ["locate-folder-b1"] }));
    mountLocate(TOKEN, "elsewhere");

    await locateAndWait({ fileId: "locate-file-b" });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("locate-folder-b1");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Folder B1");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: ROOT_B, name: "Root B" },
    ]);
  });

  it("locates a file directly inside a configured root: [virtual] + the real root name", async () => {
    seedDb({
      "locate-file-root": {
        id: "locate-file-root",
        name: "File Root",
        parentId: ROOT_B,
      },
    });
    mockedFetch.mockResolvedValue(apiResp({ parents: [ROOT_B] }));
    mountLocate(TOKEN, "elsewhere");

    await locateAndWait({ fileId: "locate-file-root" });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(ROOT_B);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Root B");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
    ]);
  });

  it("single-root locate keeps the legacy MY_DRIVE_TAB boundary", async () => {
    const ROOT_S = "locate-root-S";
    localStorage.setItem(ROOT_FOLDER_KEY, ROOT_S);
    useDriveStore.setState({
      rootFolders: [{ id: ROOT_S, name: "Single Root" }],
    });
    seedDb({
      "locate-file-s": {
        id: "locate-file-s",
        name: "File S",
        parentId: ROOT_S,
      },
    });
    mockedFetch.mockResolvedValue(apiResp({ parents: [ROOT_S] }));
    mountLocate(TOKEN, "elsewhere");

    await locateAndWait({ fileId: "locate-file-s" });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(ROOT_S);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("My Drive");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
  });

  it("Telegram track locate navigates to its root and highlights without a Google token or Drive API call", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "TG Root",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ],
    });
    const utils = mountLocate(null, "google-elsewhere");

    await locateAndWait({
      fileId: "-1001:7",
      parentId: "telegram--1001",
      parentName: "TG Root",
    });

    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("telegram--1001");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("TG Root");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: "-1001:7",
      folderId: "telegram--1001",
    });
    expect(mockedFetch).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalledWith(true);
  });

  it("Telegram track locate in a multi-root setup puts the virtual root first in history", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "google-root", name: "My Drive" },
        {
          id: "telegram--1001",
          name: "TG Root",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ],
    });
    mountLocate(TOKEN, "google-elsewhere");

    await locateAndWait({ fileId: "-1001:8" });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("telegram--1001");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("TG Root");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
    ]);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("Telegram forum track locate resolves the stored topicId into the topic folder and highlights there", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "TG Forum",
          source: "telegram",
          telegramPeerId: "-1001",
          telegramForum: true,
        },
      ],
    });
    telegramTrackGetMock.mockResolvedValue({
      accountId: "telegram:42",
      peerId: "-1001",
      messageId: 7,
      topicId: 77,
      title: "Song",
    });
    telegramTopicGetMock.mockResolvedValue({
      accountId: "telegram:42",
      peerId: "-1001",
      topicId: 77,
      title: "NHAC TET",
      deleted: false,
    });
    const utils = mountLocate(null, "google-elsewhere");

    await locateAndWait({ fileId: "-1001:7" });

    const topicFolderId = telegramTopicFolderId("-1001", 77);
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(topicFolderId);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("NHAC TET");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: "telegram--1001", name: "TG Forum" },
    ]);
    expect(utils.result.current.highlightedFileId).toMatchObject({
      id: "-1001:7",
      folderId: topicFolderId,
    });
    expect(telegramTrackGetMock).toHaveBeenCalledWith([
      expect.any(String),
      "-1001",
      7,
    ]);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("Telegram forum track locate accepts event topicId / topic parentId and falls back to General title", async () => {
    useDriveStore.setState({
      rootFolders: [
        { id: "google-root", name: "My Drive" },
        {
          id: "telegram--1001",
          name: "TG Forum",
          source: "telegram",
          telegramPeerId: "-1001",
          telegramForum: true,
        },
      ],
    });
    mountLocate(TOKEN, "google-elsewhere");

    await locateAndWait({
      fileId: "-1001:8",
      parentId: telegramTopicFolderId("-1001", 1),
    });

    const generalFolderId = telegramTopicFolderId("-1001", 1);
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(generalFolderId);
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("General");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: VIRTUAL_ROOT_ID, name: VIRTUAL_ROOT_NAME },
      { id: "telegram--1001", name: "TG Forum" },
    ]);
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("Telegram forum track locate uses event topicId when no DB row/topic folder parent is given", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "TG Forum",
          source: "telegram",
          telegramPeerId: "-1001",
          telegramForum: true,
        },
      ],
    });
    telegramTopicGetMock.mockResolvedValue({
      accountId: "telegram:42",
      peerId: "-1001",
      topicId: 5,
      title: "CHINA",
      deleted: false,
    });
    mountLocate(null, "google-elsewhere");

    await locateAndWait({ fileId: "-1001:9", topicId: 5 });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith(
      telegramTopicFolderId("-1001", 5),
    );
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("CHINA");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: "telegram--1001", name: "TG Forum" },
    ]);
  });

  it("non-forum Telegram track locate ignores topic hints and stays at the root as before", async () => {
    useDriveStore.setState({
      rootFolders: [
        {
          id: "telegram--1001",
          name: "TG Channel",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ],
    });
    mountLocate(null, "google-elsewhere");

    await locateAndWait({ fileId: "-1001:9", topicId: 5 });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("telegram--1001");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("TG Channel");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([]);
  });
});
