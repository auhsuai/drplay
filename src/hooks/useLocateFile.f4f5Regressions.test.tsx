// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useLocateFile } from "./useLocateFile";
import { captureError } from "../utils/errorLog";
import type { DriveFile } from "../db/db";
import { TOKEN, CURRENT, FAKE_TIMERS_TOFAKE, fireLocate, flushAsyncWork, locateAndWait, apiResp } from "./useLocateFile.testUtils";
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

describe("useLocateFile — F4/F5 regressions", () => {
  function captureErrorLevels(): Array<string | undefined> {
    return (captureError as unknown as Mock).mock.calls.map(
      (call) => (call[0] as { level?: string } | undefined)?.level,
    );
  }

  function sentSignalOf(callIndex: number): AbortSignal | undefined {
    return (
      mockedFetch.mock.calls[callIndex]?.[1] as
        { signal?: AbortSignal } | undefined
    )?.signal;
  }

  it("F4: keeps locating with the unknown-folder label when the main-path parent-name fetch fails", async () => {
    seedDb({ fc: { id: "fc", name: "File C", parentId: "parent-c" } });
    mockedFetch
      .mockResolvedValueOnce(apiResp({ parents: ["parent-c"] }))
      .mockRejectedValueOnce(new TypeError("Fetch failed"))
      .mockResolvedValue(apiResp({ parents: ["root"] }));
    mountLocate(TOKEN, "elsewhere");

    await act(async () => {
      fireLocate({ fileId: "fc" });
      await flushAsyncWork();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    await act(async () => {
      await flushAsyncWork();
    });

    expect(captureErrorLevels()).not.toContain("error");
    expect(setters.setCurrentFolderId).toHaveBeenCalledWith("parent-c");
    expect(setters.setCurrentFolderName).toHaveBeenCalledWith(
      "drive.unknown_folder",
    );
    expect(setters.setFolderHistory).toHaveBeenCalledWith([
      { id: "root", name: "My Drive" },
    ]);
    expect(setters.setIsLoadingTracks.mock.calls).toEqual([[true], [false]]);
  });

  it("F5: wires an AbortSignal into every Drive fetch it issues", async () => {
    seedDb({ fd: { id: "fd", name: "File D", parentId: "pe" } });
    mockedFetch
      .mockResolvedValueOnce(apiResp({ parents: ["pe"] }))
      .mockResolvedValueOnce(apiResp({ name: "Parent E" }))
      .mockResolvedValue(apiResp({ parents: ["root"] }));
    mountLocate(TOKEN, "elsewhere");

    await locateAndWait({ fileId: "fd" });

    expect(mockedFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < mockedFetch.mock.calls.length; i += 1) {
      expect(sentSignalOf(i)).toBeInstanceOf(AbortSignal);
    }
  });

  it("F5: unmounting mid-flight aborts the request signal and logs no error-level entry", async () => {
    let rejectGate!: (err: unknown) => void;
    const gate = new Promise<Response>((_resolve, reject) => {
      rejectGate = reject;
    });
    mockedFetch.mockImplementationOnce(() => gate);
    mountLocate(TOKEN, CURRENT);

    await act(async () => {
      fireLocate({ fileId: "fa" });
      await flushAsyncWork();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    unmountHook?.();
    unmountHook = undefined;

    await act(async () => {
      rejectGate(new DOMException("aborted", "AbortError"));
      await flushAsyncWork();
    });

    const signal = sentSignalOf(0);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
    expect(captureErrorLevels()).not.toContain("error");
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });

  it("F5: changing deps mid-flight aborts the in-flight request signal", async () => {
    let rejectGate!: (err: unknown) => void;
    const gate = new Promise<Response>((_resolve, reject) => {
      rejectGate = reject;
    });
    mockedFetch.mockImplementationOnce(() => gate);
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
      { initialProps: { token: TOKEN, folder: CURRENT } },
    );
    unmountHook = utils.unmount;

    await act(async () => {
      fireLocate({ fileId: "fa" });
      await flushAsyncWork();
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    utils.rerender({ token: TOKEN, folder: "folder-elsewhere" });

    await act(async () => {
      rejectGate(new DOMException("aborted", "AbortError"));
      await flushAsyncWork();
    });

    const signal = sentSignalOf(0);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
    expect(captureErrorLevels()).not.toContain("error");
    expect(setters.setCurrentFolderId).not.toHaveBeenCalled();
  });
});
