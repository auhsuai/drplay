// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useDrive } from "./useDrive";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import {
  accountRootFolderKey,
  accountRootFoldersKey,
} from "../utils/storageKeys";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID } from "../utils/driveConstants";
import { getValidToken, fetchWithAuth } from "../utils/apiClient";
import { getAppConfig, saveAppConfig } from "../utils/driveApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../utils/driveApi", () => ({
  getAppConfig: vi.fn(),
  saveAppConfig: vi.fn(),
  FOLDER_MIME: "application/vnd.google-apps.folder",
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
}));

vi.mock("../utils/history", () => ({ recordFolderVisit: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedFetchWithAuth = vi.mocked(fetchWithAuth);
const mockedGetAppConfig = vi.mocked(getAppConfig);
const mockedSaveAppConfig = vi.mocked(saveAppConfig);

type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;
const foundConfig = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});

function okFolderResponse(): Response {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        name: "Root",
        mimeType: "application/vnd.google-apps.folder",
      }),
  } as unknown as Response;
}

const GOOGLE = "a@example.com";
const TELEGRAM = "telegram:42";

type SeenFn = (value: string | null) => void;

function DriveWithRootProbe({ seen }: { seen: SeenFn }) {
  useDrive(true, "tok1");
  const appRootFolder = useDriveStore((state) => state.appRootFolder);
  // Recording during render captures COMMITTED values - the ones AppShell's
  // blur/scale/opacity lock classes are toggled on.
  seen(appRootFolder);
  return <div data-testid="root-probe">{appRootFolder ?? "null"}</div>;
}

function storeRoots(accountId: string, rootId: string, name: string): void {
  localStorage.setItem(accountRootFolderKey(accountId), rootId);
  localStorage.setItem(
    accountRootFoldersKey(accountId),
    JSON.stringify([{ id: rootId, name }]),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useDriveStore.setState({
    appRootFolder: null,
    rootFolders: [],
    currentFolderId: ROOT_FOLDER_ID,
    currentFolderName: MY_DRIVE_TAB,
    folderHistory: [],
    sortOption: "modifiedTime desc",
    isHydrated: false,
    configError: null,
    configSync: null,
  });
  useAuthStore.setState({ activeAccountId: null });
  mockedInvoke.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("tok");
  mockedFetchWithAuth.mockResolvedValue(okFolderResponse());
  mockedSaveAppConfig.mockResolvedValue(true);
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  useAuthStore.setState({ activeAccountId: null });
  await db.files.clear();
  await db.syncState.clear();
});

describe("library switch shell transition trigger", () => {
  it("Telegram -> Google keeps the shell-locked null root committed while remote roots resolve", async () => {
    storeRoots(TELEGRAM, "root-T", "Root T");
    storeRoots(GOOGLE, "root-A", "Root A");
    useAuthStore.setState({ activeAccountId: TELEGRAM });
    let resolveConfig: (value: AppConfigReadResult) => void = () => {};
    mockedGetAppConfig.mockImplementation(
      () =>
        new Promise<AppConfigReadResult>((resolve) => {
          resolveConfig = resolve;
        }),
    );

    const seen: (string | null)[] = [];
    const record = (value: string | null) => {
      seen.push(value);
    };
    render(<DriveWithRootProbe seen={record} />);
    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-T");
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });

    seen.length = 0;
    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE });
    });

    expect(seen).toContain(null);
    expect(useDriveStore.getState().appRootFolder).toBeNull();

    await waitFor(() => {
      expect(mockedGetAppConfig).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      resolveConfig(
        foundConfig({
          rootFolderId: "root-A",
          rootFolders: [{ id: "root-A", name: "Root A" }],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
    });
    expect(seen[seen.length - 1]).toBe("root-A");
  });

  it("Google -> Telegram commits the shell-locked null root before applying local Telegram roots", async () => {
    storeRoots(GOOGLE, "root-A", "Root A");
    storeRoots(TELEGRAM, "root-T", "Root T");
    useAuthStore.setState({ activeAccountId: GOOGLE });
    mockedGetAppConfig.mockResolvedValue(
      foundConfig({
        rootFolderId: "root-A",
        rootFolders: [{ id: "root-A", name: "Root A" }],
      }),
    );

    const seen: (string | null)[] = [];
    const record = (value: string | null) => {
      seen.push(value);
    };
    render(<DriveWithRootProbe seen={record} />);
    await waitFor(() => {
      expect(useDriveStore.getState().appRootFolder).toBe("root-A");
      expect(useDriveStore.getState().isHydrated).toBe(true);
    });

    seen.length = 0;
    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM });
    });

    expect(seen).toContain(null);
    expect(useDriveStore.getState().appRootFolder).toBeNull();

    await waitFor(
      () => {
        expect(useDriveStore.getState().appRootFolder).toBe("root-T");
      },
      { timeout: 2000 },
    );
    expect(seen[seen.length - 1]).toBe("root-T");
  });
});
