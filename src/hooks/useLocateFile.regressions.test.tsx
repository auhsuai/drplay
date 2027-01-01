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
  fireLocate,
  flushAsyncWork,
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

describe("useLocateFile — regressions", () => {
  it("F1 (slice 4.4): a newer locate supersedes an in-flight older one; the older result later is ignored", async () => {
    let releaseFirst!: (value: Response) => void;
    const firstCallGate = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    mockedFetch.mockImplementationOnce(() => firstCallGate);
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    const { result } = mountLocate(TOKEN, CURRENT);

    await act(async () => {
      fireLocate({ fileId: "fa" });
      await flushAsyncWork();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireLocate({
        fileId: "fb",
        parentId: CURRENT,
        parentName: "Current",
      });
      await flushAsyncWork();
    });

    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(setters.setIsLoadingTracks.mock.calls).toEqual([[true], [false]]);
    expect(result.current.highlightedFileId?.id).toBe("fb");

    await act(async () => {
      releaseFirst(apiResp({ parents: [CURRENT] }));
      await flushAsyncWork();
    });
    expect(result.current.highlightedFileId?.id).toBe("fb");
  });

  it("F3: a newer locate replaces the older highlight and is only cleared by the list callback", async () => {
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    const { result } = mountLocate(TOKEN, CURRENT);

    await locateAndWait({ fileId: "fa" });
    expect(result.current.highlightedFileId?.id).toBe("fa");

    act(() => {
      vi.advanceTimersByTime(4900);
    });
    await locateAndWait({ fileId: "fb" });
    expect(result.current.highlightedFileId?.id).toBe("fb");

    // Slice 4.2: no navigation-time timer can clear the newer locate.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.highlightedFileId?.id).toBe("fb");

    act(() => {
      result.current.clearHighlightedFile();
    });
    expect(result.current.highlightedFileId).toBeNull();
  });

  it("unmounts cleanly after a locate (no leftover highlight timers)", async () => {
    mockedFetch.mockResolvedValue(apiResp({ parents: [CURRENT] }));
    const { result, unmount } = mountLocate(TOKEN, CURRENT);

    await locateAndWait({ fileId: "uc" });
    expect(result.current.highlightedFileId?.id).toBe("uc");

    expect(() => {
      act(() => {
        unmount();
        vi.advanceTimersByTime(60_000);
      });
    }).not.toThrow();
  });

  it("B13-1: highlight survives the folder-change rerender and clears through the list callback", async () => {
    seedDb({
      fna: { id: "fna", name: "File NA", parentId: "parent-na" },
      "parent-na": { id: "parent-na", name: "Parent NA", parentId: "root" },
    });
    mockedFetch.mockResolvedValue(apiResp({ parents: ["parent-na"] }));
    const utils = renderHook(
      ({ token, folder }: { token: string | null; folder: string }) =>
        useLocateFile(
          token,
          folder,
          setters.setCurrentFolderId,
          setters.setCurrentFolderName,
          setters.setFolderHistory,
          setters.setActiveTab,
          setters.setIsLoadingTracks,
        ),
      { initialProps: { token: TOKEN, folder: "elsewhere" } },
    );
    unmountHook = utils.unmount;

    await locateAndWait({ fileId: "fna" });
    expect(utils.result.current.highlightedFileId?.id).toBe("fna");

    // Simulate the real store commit: navigation finished, so the consumer
    // re-renders the hook with the destination folder as currentFolderId.
    utils.rerender({ token: TOKEN, folder: "parent-na" });

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(utils.result.current.highlightedFileId?.id).toBe("fna");

    act(() => {
      utils.result.current.clearHighlightedFile();
    });
    expect(utils.result.current.highlightedFileId).toBeNull();
  });
});
