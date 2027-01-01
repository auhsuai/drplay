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
import {
  TOKEN,
  CURRENT,
  FAKE_TIMERS_TOFAKE,
  locateAndWait,
  apiResp,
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

const mockedFetch = fetchWithAuthMock;
const filesGet = filesGetMock;

const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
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

describe("useLocateFile — behavior contract", () => {
  it("locates a file via the Drive API, rebuilds history and navigates to the parent", async () => {
    seedDb({
      fa: { id: "fa", name: "File A", parentId: "parent-a" },
      "parent-a": { id: "parent-a", name: "Parent A", parentId: "root" },
    });
    mockedFetch.mockResolvedValue(apiResp({ parents: ["parent-a"] }));
    const { result } = mountLocate(TOKEN, "elsewhere");

    await locateAndWait({ fileId: "fa" });

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]?.[0]).toBe(
      `${DRIVE_FILES_URL}/fa?fields=parents`,
    );
    expect(setters.setActiveTab).toHaveBeenCalledWith("My Drive");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("parent-a");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Parent A");
    expect(setters.setFolderHistory).toHaveBeenCalledTimes(1);
    const history = setters.setFolderHistory.mock.calls[0]?.[0] as Array<{
      id: string;
      name: string;
    }>;
    expect(history).toEqual([{ id: "root", name: "My Drive" }]);
    expect(history.some((entry) => entry.id === "elsewhere")).toBe(false);
    expect(result.current.highlightedFileId?.id).toBe("fa");
    expect(setters.setIsLoadingTracks.mock.calls).toEqual([[true], [false]]);
  });

  it("falls back to Dexie when the API responds !ok", async () => {
    seedDb({
      fb: { id: "fb", name: "File B", parentId: "parent-b" },
      "parent-b": { id: "parent-b", name: "Parent B", parentId: "root" },
    });
    mockedFetch.mockResolvedValue(apiResp({}, false));
    mountLocate(TOKEN, "other");

    await locateAndWait({ fileId: "fb" });

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("parent-b");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith("Parent B");
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: "root", name: "My Drive" },
    ]);
  });

  it("strips the drive_ prefix before looking the file up", async () => {
    seedDb({});
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    const { result } = mountLocate(TOKEN, CURRENT);

    await locateAndWait({ fileId: `drive_pf1` });

    expect(mockedFetch.mock.calls[0]?.[0]).toBe(
      `${DRIVE_FILES_URL}/pf1?fields=parents`,
    );
    expect(result.current.highlightedFileId?.id).toBe("pf1");
  });

  it("is a no-op when accessToken is null", async () => {
    const { result } = mountLocate(null, CURRENT);

    await locateAndWait({ fileId: "fz" });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(filesGet).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalled();
    expect(result.current.highlightedFileId).toBeNull();
  });

  it("ignores malformed events without crashing", async () => {
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    mountLocate(TOKEN, CURRENT);

    await locateAndWait(undefined);
    await locateAndWait(null);
    await locateAndWait({});
    await locateAndWait({ fileId: 123 });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(filesGet).not.toHaveBeenCalled();
    expect(setters.setIsLoadingTracks).not.toHaveBeenCalled();
  });

  it("caps rebuilt history at 20 ancestors", async () => {
    const map: Record<string, Partial<DriveFile>> = {
      deepfile: { id: "deepfile", name: "Deep File", parentId: "d1" },
    };
    for (let i = 1; i <= 25; i += 1) {
      map[`d${String(i)}`] = {
        id: `d${String(i)}`,
        name: `D${String(i)}`,
        parentId: `d${String(i + 1)}`,
      };
    }
    seedDb(map);
    mockedFetch.mockResolvedValue(apiResp({ parents: ["d1"] }));
    mountLocate(TOKEN, "far");

    await locateAndWait({ fileId: "deepfile" });

    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("d1");
    const history = setters.setFolderHistory.mock.calls[0]?.[0] as Array<{
      id: string;
      name: string;
    }>;
    expect(history).toHaveLength(20);
    expect(history[0]?.name).toBe("D21");
    expect(history.some((entry) => entry.id === "d1")).toBe(false);
  });

  it("keeps the highlight until the list reports it landed and clearHighlightedFile runs (no navigation-time timer)", async () => {
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    const { result } = mountLocate(TOKEN, CURRENT);

    await locateAndWait({ fileId: "hl" });
    expect(result.current.highlightedFileId?.id).toBe("hl");

    // Slice 4.2: the highlight countdown starts when the target row appears in
    // the listing, not when locate navigates. The list owns that timer and
    // clears through this callback; useLocateFile itself never clears on time.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.highlightedFileId?.id).toBe("hl");

    act(() => {
      result.current.clearHighlightedFile();
    });
    expect(result.current.highlightedFileId).toBeNull();
  });
});
