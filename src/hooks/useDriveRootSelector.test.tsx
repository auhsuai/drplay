// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { wipeFileRowsForUser } from "../db/fileRows";
import { getAppConfig, saveAppConfig } from "../utils/driveApi";
import { showErrorToast } from "../utils/simpleToast";
import { getValidToken } from "../utils/apiClient";
import { CLEAR_LOCAL_CACHE_CMD } from "../utils/cache";
import { captureError } from "../utils/errorLog";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import {
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  DB_NAV_STATE_KEY,
  FOLDER_HISTORY_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  USER_EMAIL_KEY,
  accountCurrentFolderIdKey,
  accountCurrentFolderNameKey,
  accountDbNavStateKey,
  accountFolderHistoryKey,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountRootFoldersUpdatedKey,
} from "../utils/storageKeys";
import {
  MY_DRIVE_TAB,
  ROOT_FOLDER_ID,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import type { RootFolder } from "../utils/rootFolders";
import { useDriveRootSelector } from "./useDriveRootSelector";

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

type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;

const foundConfig = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});
const mockedWipeFileRowsForUser = vi.mocked(wipeFileRowsForUser);
const mockedCaptureError = vi.mocked(captureError);

const makeRoots = (ids: string[]): RootFolder[] =>
  ids.map((id) => ({ id, name: `Root ${id}` }));

const readStoredRoots = (): unknown => {
  const raw = localStorage.getItem(ROOT_FOLDERS_KEY);
  return raw === null ? null : JSON.parse(raw);
};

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

describe("commitRootFolders - single root", () => {
  it("lands a single Telegram root on its app-local alias instead of My Drive", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        {
          id: "telegram--1001",
          name: "Saved Channel",
          source: "telegram",
          telegramPeerId: "-1001",
        },
      ]);
    });

    expect(committed).toBe(true);
    const state = useDriveStore.getState();
    expect(state.currentFolderId).toBe("telegram--1001");
    expect(state.currentFolderName).toBe("Saved Channel");
  });

  it("writes both localStorage keys, lands on the root, and saves one config", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(readStoredRoots()).toEqual([{ id: "root-A", name: "Music" }]);

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual([{ id: "root-A", name: "Music" }]);
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe("root-A");
    expect(state.currentFolderName).toBe(MY_DRIVE_TAB);
    expect(state.folderHistory).toEqual([]);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-A",
      rootFolderName: "Music",
      rootFolders: [{ id: "root-A", name: "Music" }],
      updatedAt: expect.any(Number),
    };
    // P3: the document is written by appConfigDoc.updateAppConfig, which
    // forwards its (absent) signal as the third argument.
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });
});

describe("commitRootFolders - multiple roots", () => {
  it("lands on the virtual root, keeps the primary in the legacy key, and saves one config", async () => {
    const { result } = renderHook(() => useDriveRootSelector());
    const roots = makeRoots(["root-A", "root-B"]);

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(readStoredRoots()).toEqual(roots);

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual(roots);
    expect(state.appRootFolder).toBe("root-A");
    expect(state.currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(state.currentFolderName).toBe(VIRTUAL_ROOT_NAME);
    expect(state.folderHistory).toEqual([]);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-A",
      rootFolderName: "Root root-A",
      rootFolders: roots,
      updatedAt: expect.any(Number),
    };
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });

  it("accepts exactly 20 roots", async () => {
    const { result } = renderHook(() => useDriveRootSelector());
    const roots = makeRoots(
      Array.from({ length: 20 }, (_, i) => `r${String(i + 1)}`),
    );

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().rootFolders).toEqual(roots);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });
});

describe("commitRootFolders - 20-root total cap across accounts", () => {
  const GOOGLE_A = "a@example.com";
  const TELEGRAM = "telegram:42";
  const rootsWithPrefix = (prefix: string, count: number): RootFolder[] =>
    makeRoots(
      Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1)}`),
    );

  afterEach(() => {
    useAuthStore.setState({ activeAccountId: null });
  });

  it("rejects a commit that would make the cross-account total exceed 20, leaving both accounts untouched", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 8);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    useDriveStore.setState({
      appRootFolder: "g1",
      rootFolders: googleRoots,
      currentFolderId: VIRTUAL_ROOT_ID,
      currentFolderName: VIRTUAL_ROOT_NAME,
      folderHistory: [],
    });
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(
        rootsWithPrefix("g", 13),
      );
    });

    expect(committed).toBe(false);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(googleRoots);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
    expect(useDriveStore.getState().rootFolders).toEqual(googleRoots);
    expect(useDriveStore.getState().appRootFolder).toBe("g1");
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "useDrive",
        message: expect.stringContaining(
          "commit-roots-over-cap",
        ) as unknown as string,
      }),
    );
  });

  it("allows a commit that brings the cross-account total to exactly 20", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 7);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    const next = rootsWithPrefix("g", 13);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(next);
    });

    expect(committed).toBe(true);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(next);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
    expect(useDriveStore.getState().rootFolders).toEqual(next);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });

  it("counts only the new list for the active account (shrinking stays allowed when another account is full)", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    const googleRoots = rootsWithPrefix("g", 12);
    const telegramRoots = rootsWithPrefix("t", 8);
    localStorage.setItem(
      accountRootFoldersKey(GOOGLE_A),
      JSON.stringify(googleRoots),
    );
    localStorage.setItem(
      accountRootFoldersKey(TELEGRAM),
      JSON.stringify(telegramRoots),
    );
    const next = [{ id: "g1", name: "Root g1" }];
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(next);
    });

    expect(committed).toBe(true);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual(next);
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual(telegramRoots);
  });
});

describe("commitRootFolders - multi-source roots", () => {
  it("persists source, resourceKey and capabilities to local storage and the cloud payload", async () => {
    const roots: RootFolder[] = [
      { id: "g1", name: "My Drive", source: "google" },
      {
        id: "s1",
        name: "Shared",
        source: "shared",
        resourceKey: "rk-1",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      },
      {
        id: "telegram:42",
        name: "Saved",
        source: "telegram",
        capabilities: { canDownload: true },
      },
    ];
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders(roots);
    });

    expect(committed).toBe(true);
    expect(readStoredRoots()).toEqual(roots);
    expect(useDriveStore.getState().rootFolders).toEqual(roots);
    expect(useDriveStore.getState().currentFolderId).toBe(VIRTUAL_ROOT_ID);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({
        rootFolderId: "g1",
        rootFolderName: "My Drive",
        rootFolders: roots,
      }),
      undefined,
    );
  });
});

describe("commitRootFolders - invalid input", () => {
  beforeEach(() => {
    localStorage.setItem(ROOT_FOLDER_KEY, "keep-me");
    localStorage.setItem(ROOT_FOLDERS_KEY, "keep-list");
    useDriveStore.setState({
      appRootFolder: "keep-me",
      rootFolders: [{ id: "keep-me", name: "Keep" }],
      currentFolderId: "keep-me",
      currentFolderName: "Keep",
      folderHistory: [{ id: "keep-me", name: "Keep" }],
    });
  });

  it.each([
    [
      "21 roots",
      makeRoots(Array.from({ length: 21 }, (_, i) => `r${String(i + 1)}`)),
    ],
    [
      "duplicate ids",
      [
        { id: "dup", name: "One" },
        { id: "dup", name: "Two" },
      ],
    ],
    ["a blank id", [{ id: "", name: "Nobody" }]],
  ])(
    "rejects %s without touching store or localStorage",
    async (_label, roots) => {
      const { result } = renderHook(() => useDriveRootSelector());

      let committed: boolean | undefined;
      await act(async () => {
        committed = await result.current.commitRootFolders(roots);
      });

      expect(committed).toBe(false);
      expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("keep-me");
      expect(localStorage.getItem(ROOT_FOLDERS_KEY)).toBe("keep-list");
      expect(useDriveStore.getState().rootFolders).toEqual([
        { id: "keep-me", name: "Keep" },
      ]);
      expect(useDriveStore.getState().appRootFolder).toBe("keep-me");
      expect(useDriveStore.getState().currentFolderId).toBe("keep-me");
      expect(useDriveStore.getState().currentFolderName).toBe("Keep");
      expect(useDriveStore.getState().folderHistory).toEqual([
        { id: "keep-me", name: "Keep" },
      ]);
      expect(mockedSaveAppConfig).not.toHaveBeenCalled();
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          message: expect.stringContaining(
            "commit-roots-invalid",
          ) as unknown as string,
        }),
      );
    },
  );
});

describe("commitRootFolders - cloud save failures never roll back the session", () => {
  it("keeps the applied state when saveAppConfig resolves false", async () => {
    mockedSaveAppConfig.mockResolvedValue(false);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "save-config-unsaved",
        ) as unknown as string,
      }),
    );
  });

  it("swallows a thrown saveAppConfig and keeps the applied state", async () => {
    mockedSaveAppConfig.mockRejectedValue(new Error("upload boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "root-A", name: "Music" },
    ]);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining(
          "save-config-failed",
        ) as unknown as string,
      }),
    );
  });
});

describe("commitRootFolders - account-scoped cache invalidation", () => {
  it("uses the store-wide clear while the owner is still the sentinel", async () => {
    const clearSpy = vi.spyOn(db.files, "clear");
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).not.toHaveBeenCalled();
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });

  it("wipes only the current account's rows for a real owner", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "a@x");
    const clearSpy = vi.spyOn(db.files, "clear");
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedWipeFileRowsForUser).toHaveBeenCalledTimes(1);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("a@x");
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(mockedInvoke).toHaveBeenCalledWith(CLEAR_LOCAL_CACHE_CMD);
  });
});

describe("commitRootFolders - local version marker & nav snapshot invalidation", () => {
  it("writes the version marker and reuses it as saveAppConfig.updatedAt", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    const markerRaw = localStorage.getItem(ROOT_FOLDERS_UPDATED_KEY);
    expect(markerRaw).not.toBeNull();
    const marker = Number(markerRaw);
    expect(Number.isFinite(marker)).toBe(true);

    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig = mockedSaveAppConfig.mock.calls[0]?.[1] as
      Record<string, unknown> | undefined;
    expect(savedConfig?.updatedAt).toBe(marker);
  });

  it("deletes the persisted nav snapshot (Dexie + legacy keys) on commit", async () => {
    await db.syncState.put({
      key: DB_NAV_STATE_KEY,
      value: { id: "old-folder", name: "Old", history: [] },
    });
    localStorage.setItem(CURRENT_FOLDER_ID_KEY, "old-folder");
    localStorage.setItem(CURRENT_FOLDER_NAME_KEY, "Old");
    localStorage.setItem(
      FOLDER_HISTORY_KEY,
      JSON.stringify([{ id: "old-folder", name: "Old" }]),
    );

    const { result } = renderHook(() => useDriveRootSelector());
    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(await db.syncState.get(DB_NAV_STATE_KEY)).toBeUndefined();
    expect(localStorage.getItem(CURRENT_FOLDER_ID_KEY)).toBeNull();
    expect(localStorage.getItem(CURRENT_FOLDER_NAME_KEY)).toBeNull();
    expect(localStorage.getItem(FOLDER_HISTORY_KEY)).toBeNull();
  });

  it("still commits when the nav-snapshot delete fails", async () => {
    vi.spyOn(db.syncState, "delete").mockRejectedValue(new Error("dexie boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-A");
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "commit-nav-state-clear-failed",
        ) as unknown as string,
      }),
    );
  });
});

describe("handleSelectRootFolder - legacy single-root wrapper", () => {
  it("commits exactly one root named My Drive and saves that payload", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.handleSelectRootFolder("root-Z");
    });

    const state = useDriveStore.getState();
    expect(state.rootFolders).toEqual([{ id: "root-Z", name: MY_DRIVE_TAB }]);
    expect(state.appRootFolder).toBe("root-Z");
    expect(state.currentFolderId).toBe("root-Z");
    expect(state.currentFolderName).toBe(MY_DRIVE_TAB);
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-Z");
    expect(readStoredRoots()).toEqual([{ id: "root-Z", name: MY_DRIVE_TAB }]);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
    const savedConfig: Record<string, unknown> = {
      rootFolderId: "root-Z",
      rootFolderName: MY_DRIVE_TAB,
      rootFolders: [{ id: "root-Z", name: MY_DRIVE_TAB }],
      updatedAt: expect.any(Number),
    };
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      savedConfig,
      undefined,
    );
  });
});

// P1 conflation fix, phase 4: a commit whose CLOUD write failed is still a
// successful LOCAL commit (the user can work), but the app must not imply the
// config reached Drive — the other build/origin would still read the old one.
describe("commitRootFolders cloud write truthfulness", () => {
  it("cloud false ⇒ still returns true locally, marks configSync unsaved, toasts", async () => {
    mockedSaveAppConfig.mockResolvedValue(false);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(useDriveStore.getState().configError).toBeNull();
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
  });

  it("cloud throw ⇒ still returns true locally, marks configSync unsaved, toasts", async () => {
    mockedSaveAppConfig.mockRejectedValue(new Error("upload boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
  });

  it("no valid token ⇒ still commits locally, marks unsaved and keeps a retryable payload", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const { result } = renderHook(() => useDriveRootSelector());

    let committed: boolean | undefined;
    await act(async () => {
      committed = await result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });

    expect(committed).toBe(true);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );

    // The payload is retryable once a token is available again.
    mockedGetValidToken.mockResolvedValue("tok");
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });
    mockedSaveAppConfig.mockResolvedValue(true);
    let retried: boolean | undefined;
    await act(async () => {
      retried = await result.current.retryConfigSync();
    });
    expect(retried).toBe(true);
    expect(useDriveStore.getState().configSync).toBe("saved");
  });

  it("cache-cleanup failure ⇒ marks unsaved, keeps the payload retryable, toasts", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("cache boom"));
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(useDriveStore.getState().configSync).toBe("unsaved");
    expect(mockedShowErrorToast).toHaveBeenCalledWith(
      "folder_selection.roots_commit_failed",
    );
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          "root-select-cleanup-failed",
        ) as unknown as string,
      }),
    );

    // Still retryable with the payload of that commit.
    mockedGetAppConfig.mockResolvedValue({ status: "missing" });
    mockedSaveAppConfig.mockResolvedValue(true);
    let retried: boolean | undefined;
    await act(async () => {
      retried = await result.current.retryConfigSync();
    });
    expect(retried).toBe(true);
    expect(mockedSaveAppConfig).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({ rootFolderId: "root-A" }),
      undefined,
    );
  });

  it("cloud success ⇒ marks configSync saved and never toasts", async () => {
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(useDriveStore.getState().configSync).toBe("saved");
    expect(mockedShowErrorToast).not.toHaveBeenCalled();
  });
});

// P3 regression: `drplay_config.json` is ONE document shared by the root-folder
// feature and the skip-segment feature. Before this phase the hook wrote its
// own object as the WHOLE document, so committing a root folder deleted every
// stored segment on Drive (they "came back" only from the other device's copy,
// or never). The write must now be a read-merge-write.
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

describe("commitRootFolders - active account scoping (slice 4A)", () => {
  const GOOGLE_A = "a@example.com";
  const TELEGRAM = "telegram:42";

  afterEach(() => {
    useAuthStore.setState({ activeAccountId: null });
  });

  it("writes scoped keys for the active Google account, wipes its rows, and uploads config", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    await db.syncState.put({
      key: accountDbNavStateKey(GOOGLE_A),
      value: { id: "old-folder", name: "Old", history: [] },
    });
    localStorage.setItem(accountCurrentFolderIdKey(GOOGLE_A), "old-folder");
    localStorage.setItem(accountCurrentFolderNameKey(GOOGLE_A), "Old");
    localStorage.setItem(
      accountFolderHistoryKey(GOOGLE_A),
      JSON.stringify([{ id: "old-folder", name: "Old" }]),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-A", name: "Music" }]);
    });

    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(GOOGLE_A)) ?? "null",
      ),
    ).toEqual([{ id: "root-A", name: "Music" }]);
    expect(
      localStorage.getItem(accountRootFoldersUpdatedKey(GOOGLE_A)),
    ).not.toBeNull();
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
    expect(
      await db.syncState.get(accountDbNavStateKey(GOOGLE_A)),
    ).toBeUndefined();
    expect(
      localStorage.getItem(accountCurrentFolderIdKey(GOOGLE_A)),
    ).toBeNull();
    expect(
      localStorage.getItem(accountCurrentFolderNameKey(GOOGLE_A)),
    ).toBeNull();
    expect(localStorage.getItem(accountFolderHistoryKey(GOOGLE_A))).toBeNull();
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith(GOOGLE_A);
    expect(mockedSaveAppConfig).toHaveBeenCalledTimes(1);
  });

  it("Telegram active commits scoped keys locally and never writes Drive config", async () => {
    useAuthStore.setState({ activeAccountId: TELEGRAM });
    useDriveStore.setState({
      appRootFolder: null,
      rootFolders: [],
      currentFolderId: ROOT_FOLDER_ID,
      currentFolderName: MY_DRIVE_TAB,
      folderHistory: [],
    });
    const { result } = renderHook(() => useDriveRootSelector());

    await act(async () => {
      await result.current.commitRootFolders([{ id: "root-T", name: "Music" }]);
    });

    expect(localStorage.getItem(accountRootFolderKey(TELEGRAM))).toBe("root-T");
    expect(
      JSON.parse(
        localStorage.getItem(accountRootFoldersKey(TELEGRAM)) ?? "null",
      ),
    ).toEqual([{ id: "root-T", name: "Music" }]);
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith(TELEGRAM);
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
    expect(mockedGetAppConfig).not.toHaveBeenCalled();
    expect(mockedShowErrorToast).not.toHaveBeenCalled();
  });

  it("does not upload the cloud config when the active account changes mid-commit", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_A });
    let resolveToken: (v: string | null) => void = () => {};
    mockedGetValidToken.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveToken = resolve;
        }),
    );
    const { result } = renderHook(() => useDriveRootSelector());

    let commitPromise: Promise<boolean> = Promise.resolve(false);
    act(() => {
      commitPromise = result.current.commitRootFolders([
        { id: "root-A", name: "Music" },
      ]);
    });
    await vi.waitFor(() => {
      expect(mockedGetValidToken).toHaveBeenCalledTimes(1);
    });
    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });
    await act(async () => {
      resolveToken("tok");
      await commitPromise;
    });

    expect(localStorage.getItem(accountRootFolderKey(GOOGLE_A))).toBe("root-A");
    expect(mockedSaveAppConfig).not.toHaveBeenCalled();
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
