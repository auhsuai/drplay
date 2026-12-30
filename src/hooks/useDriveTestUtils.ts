import "fake-indexeddb/auto";
import { waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { wipeFileRowsForUser } from "../db/fileRows";
import { useDriveStore } from "../store/driveStore";
import { ROOT_FOLDER_KEY, ROOT_FOLDERS_KEY, accountRootFoldersKey } from "../utils/storageKeys";
import { getValidToken, fetchWithAuth } from "../utils/apiClient";
import { getAppConfig, saveAppConfig } from "../utils/driveApi";
import { captureError } from "../utils/errorLog";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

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

// Partial mock: every other fileRows helper stays real, but the wipe becomes
// observable. The mock calls through to the real account-scoped delete, so the
// isolation assertions exercise the actual Dexie query.
vi.mock("../db/fileRows", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/fileRows")>();
  return {
    ...actual,
    wipeFileRowsForUser: vi.fn(actual.wipeFileRowsForUser),
  };
});

vi.mock("../utils/history", () => ({
  recordFolderVisit: vi.fn(),
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

export const mockedInvoke = vi.mocked(invoke);

export const mockedGetValidToken = vi.mocked(getValidToken);

export const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

export const mockedGetAppConfig = vi.mocked(getAppConfig);

export const mockedSaveAppConfig = vi.mocked(saveAppConfig);

export const mockedWipeFileRowsForUser = vi.mocked(wipeFileRowsForUser);

export const mockedCaptureError = vi.mocked(captureError);

// getAppConfig now returns a discriminated read result: a confirmed absence
// ("missing") is NOT the same as an unreadable remote ("failed"), so the mocks
// state which one they model instead of collapsing everything into null.
export type AppConfigReadResult = Awaited<ReturnType<typeof getAppConfig>>;

export const foundConfig = (config: Record<string, unknown>): AppConfigReadResult => ({
  status: "found",
  config,
});

export const missingConfig = (): AppConfigReadResult => ({ status: "missing" });

export const failedConfig = (
  reason: "search" | "download" | "network" | "malformed" | "aborted",
): AppConfigReadResult => ({ status: "failed", reason });

export function makeOkFolderResponse() {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        id: "root-A",
        name: "Root A",
        mimeType: "application/vnd.google-apps.folder",
      }),
  } as unknown as Response;
}

export const FOLDER_MIME = "application/vnd.google-apps.folder";

export function okFolderResponse(name: string, extra?: Record<string, unknown>) {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        name,
        mimeType: FOLDER_MIME,
        ...extra,
      }),
  } as unknown as Response;
}

export function errorResponse(status: number) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({}),
  } as unknown as Response;
}

export function mockVerifyByRootId(byId: Record<string, Response>) {
  mockedFetchWithAuth.mockImplementation((url) => {
    const urlText = typeof url === "string" ? url : url.url;
    const rootId = Object.keys(byId).find((id) =>
      urlText.includes(`/files/${encodeURIComponent(id)}?`),
    );
    const response = rootId === undefined ? undefined : byId[rootId];
    if (response === undefined) {
      return Promise.reject(new Error(`unexpected verify url: ${urlText}`));
    }
    return Promise.resolve(response);
  });
}

export const seedLocalRoots = (
  roots: { id: string; name: string }[],
  primary: string,
) => {
  localStorage.setItem(ROOT_FOLDERS_KEY, JSON.stringify(roots));
  localStorage.setItem(ROOT_FOLDER_KEY, primary);
};

export const readStoredRoots = (accountId?: string): unknown => {
  const raw = localStorage.getItem(
    accountId === undefined
      ? ROOT_FOLDERS_KEY
      : accountRootFoldersKey(accountId),
  );
  return raw === null ? null : JSON.parse(raw);
};

export const waitForInit = () => {
  // isHydrated flips only in useDriveInit's finally block, after applyNavTarget
  // has committed the restored currentFolderId. Waiting on appRootFolder alone
  // can observe the intermediate state during the async nav-state read.
  return waitFor(() => {
    expect(useDriveStore.getState().isHydrated).toBe(true);
  });
};
