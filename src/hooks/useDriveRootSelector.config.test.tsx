// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {invoke} from "@tauri-apps/api/core";
import {db} from "../db/db";

import {getAppConfig, saveAppConfig} from "../utils/driveApi";
import {showErrorToast} from "../utils/simpleToast";
import {getValidToken} from "../utils/apiClient";

import {captureError} from "../utils/errorLog";
import {useDriveStore} from "../store/driveStore";


import {MY_DRIVE_TAB, ROOT_FOLDER_ID} from "../utils/driveConstants";

import {useDriveRootSelector} from "./useDriveRootSelector";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../utils/driveApi", () => ({
  saveAppConfig: vi.fn(),
  getAppConfig: vi.fn(),
}));

// The hook resolves the existing toast key through i18next's global `t` and
// surfaces failures via showErrorToast; both are observable seams here.
vi.mock("i18next", () => ({
  t: (key: string) => key,
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
}));

vi.mock("../db/fileRows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/fileRows")>();
  return {
    ...actual,
    wipeFileRowsForUser: vi.fn(actual.wipeFileRowsForUser),
  };
});

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedSaveAppConfig = vi.mocked(saveAppConfig);
const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedShowErrorToast = vi.mocked(showErrorToast);

const mockedCaptureError = vi.mocked(captureError);
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDriveStore.setState({
    appRootFolder: null,
    rootFolders: [],
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
    sortOption: "name",
  });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedSaveAppConfig.mockResolvedValue(true);
  mockedGetAppConfig.mockResolvedValue({ status: "missing" });
  useDriveStore.setState({ configError: null, configSync: null });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await db.files.clear();
  await db.syncState.clear();
});

import {foundConfig} from "./useDriveRootSelector.testUtils";

describe("commitRootFolders preserves other features' config keys (P3 merge-write)", () => {
  const SEGMENT_DOC = {
    v: 1,
    updatedAt: 1_700_000_000_000,
    segments: [
      {
        id: "seg-1",
        scope: { kind: "file", trackId: "track-1" },
        start: 0,
        end: 12,
        category: "intro",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };

  it("keeps the existing skipSegments document when committing root folders", async () => {
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ skipSegments: SEGMENT_DOC, updatedAt: 5 }),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const saved = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    // The segment document must survive the root-folder commit verbatim.
    expect(saved?.skipSegments).toEqual(SEGMENT_DOC);
    // …while the root-folder keys are the ones this commit owns.
    expect(saved).toMatchObject({
      rootFolderId: "root-A",
      rootFolderName: "Music",
      rootFolders: [{ id: "root-A", name: "Music" }],
    });
  });

  it("keeps an UNKNOWN future key when committing root folders", async () => {
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ futureField: { nested: [1, 2] } }),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    const saved = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    expect(saved?.futureField).toEqual({ nested: [1, 2] });
  });

  it("does NOT write when the config read failed (unknown remote state)", async () => {
    // Writing on an unknown remote state is how a root commit clobbers the
    // other device's segments: the local commit stands, the cloud write waits.
    mockedGetAppConfig.mockResolvedValue({
      status: "failed",
      reason: "network",
    });
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
  });
});


describe("retryConfigSync", () => {
  // Commits with a failed cloud write, then clears the spy so the retry's own
  // call is the only observable one. Returns the ORIGINAL payload so the test
  // can prove the retry reuses it byte-for-byte (same updatedAt).
  const commitWithFailedCloud = async () => {
    mockedSaveAppConfig.mockResolvedValue(false);
    const hook = renderHook(() => useDriveRootSelector());
    await act(async () => {
      await hook.result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });
    const payload = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    if (payload === undefined) throw new Error("expected a cloud save call");
    mockedSaveAppConfig.mockClear();
    return { hook, payload };
  };

  it("returns false when there is no pending payload", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    let retried: boolean | undefined;
    await act(async () => {
      retried = await result.current.retryConfigSync();
    });

    expect(retried).toBe(false);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedGetAppConfig).not.toHaveBeenCalled();
  });

  it("re-uploads the SAME payload (identical updatedAt) exactly once on success", async () => {
    const { hook, payload } = await commitWithFailedCloud();
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });
    mockedSaveAppConfig.mockResolvedValue(true);
    // Count only the retry's own reads (the failed commit read once itself).
    mockedGetAppConfig.mockClear();

    let retried: boolean | undefined;
    await act(async () => {
      retried = await hook.result.current.retryConfigSync();
    });

    expect(retried).toBe(true);
    // Two reads: the retry's own "is the remote newer?" guard, then the merge
    // read inside updateAppConfig. The guard MUST stay — it is what refuses to
    // clobber a newer document — and the merge read is what preserves the other
    // feature's keys.
    expect(mockedGetAppConfig).toHaveBeenCalledTimes(2);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({
      rootFolderId: "root-A",
      rootFolderName: "Music",
      rootFolders: [{ id: "root-A", name: "Music" }],
    });
    expect(typeof payload.updatedAt).toBe("number");
    // The same intent, not a freshly stamped one: the retry reuses the pending
    // updatedAt (a newer value could supersede a newer remote config).
    const retriedDoc = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    expect(retriedDoc).toEqual(payload);
    expect(mockedSaveAppConfig).toHaveBeenCalledWith("tok", payload, undefined);
    expect(useDriveStore.getState().configSync).toBe("saved");
  });

  it("does NOT upload when the remote config is NEWER (other origin won)", async () => {
    const { hook, payload } = await commitWithFailedCloud();
    const marker = payload.updatedAt as number;
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-Z", updatedAt: marker + 5_000 }),
    );

    let retried: boolean | undefined;
    await act(async () => {
      retried = await hook.result.current.retryConfigSync();
    });

    expect(retried).toBe(true);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("saved");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "config-retry-superseded",
        ) as unknown as string,
      }),
    );
  });

  it("does NOT upload when the remote read fails and stays unsaved", async () => {
    const { hook } = await commitWithFailedCloud();
    mockedGetAppConfig.mockResolvedValue({
      status: "failed",
      reason: "network",
    });

    let retried: boolean | undefined;
    await act(async () => {
      retried = await hook.result.current.retryConfigSync();
    });

    expect(retried).toBe(false);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "config-retry-skipped-unavailable",
        ) as unknown as string,
      }),
    );
  });

  it("uploads when the remote is OLDER than the pending payload", async () => {
    const { hook, payload } = await commitWithFailedCloud();
    const marker = payload.updatedAt as number;
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({ rootFolderId: "root-A", updatedAt: marker - 5_000 }),
    );
    mockedSaveAppConfig.mockResolvedValue(true);

    let retried: boolean | undefined;
    await act(async () => {
      retried = await hook.result.current.retryConfigSync();
    });

    expect(retried).toBe(true);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(useDriveStore.getState().configSync).toBe("saved");
  });
});
