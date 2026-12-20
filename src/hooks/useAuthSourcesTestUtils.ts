import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useAuth } from "./useAuth";
import { useAuthStore } from "../store/authStore";
import { readRefreshToken, deleteRefreshToken, revokeGoogleToken, scheduleProactiveRefresh, stopProactiveRefresh, fetchWithAuth, writeRefreshToken } from "../utils/apiClient";
import { clearAllMetadataCache, wipePersistedMetadataCache, wipePersistedMetadataCacheForUser } from "../utils/metadata";
import { captureError } from "../utils/errorLog";
import { wipeFileRowsForUser } from "../db/fileRows";
import { wipeUploadSessionsForUser } from "../utils/uploadSessionStore";
import { wipeUploadFolderMapsForUser } from "../utils/uploadFolderMapStore";
import { discardAllUploads } from "../utils/uploadQueue";
import { startProSyncWorker, stopProSyncWorker } from "../utils/proSyncManager";
import { purgeServiceWorkerByteCache } from "../utils/swByteCachePurge";
import type { TelegramProfile, TelegramStatus } from "../utils/telegram";

const mocks = vi.hoisted(() => ({
  sessionId: { value: 0 },
  getTelegramStatus: vi.fn(),
  refreshTelegramProfile: vi.fn(),
  logoutTelegram: vi.fn(),
  wipeSyncStateDelete: vi.fn(() => Promise.resolve()),
  clearFullSyncCheckpoint: vi.fn(() => Promise.resolve()),
}));

export { mocks };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/telegram")>();
  return {
    ...actual,
    getTelegramStatus: mocks.getTelegramStatus,
    refreshTelegramProfile: mocks.refreshTelegramProfile,
    logoutTelegram: mocks.logoutTelegram,
  };
});

vi.mock("../db/db", () => ({
  db: {
    files: { clear: vi.fn(() => Promise.resolve()) },
    syncState: { delete: mocks.wipeSyncStateDelete },
  },
}));

vi.mock("../db/fileRows", () => ({
  wipeFileRowsForUser: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/uploadSessionStore", () => ({
  wipeUploadSessionsForUser: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/uploadQueue", () => ({
  discardAllUploads: vi.fn(),
}));

vi.mock("../utils/uploadFolderMapStore", () => ({
  wipeUploadFolderMapsForUser: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/swByteCachePurge", () => ({
  purgeServiceWorkerByteCache: vi.fn(),
}));

vi.mock("../workers/fullSyncCheckpoint", () => ({
  clearFullSyncCheckpoint: mocks.clearFullSyncCheckpoint,
}));

vi.mock("../utils/proSyncManager", () => ({
  startProSyncWorker: vi.fn(),
  stopProSyncWorker: vi.fn(() => Promise.resolve()),
  setTokenRefreshHandler: vi.fn(),
  updateWorkerToken: vi.fn(),
  triggerProSync: vi.fn(),
}));

vi.mock("./useProSyncPoller", () => ({
  PRO_SYNC_POLL_MS: 1000,
  useProSyncPoller: vi.fn(),
}));

vi.mock("../utils/apiClient", () => ({
  revokeGoogleToken: vi.fn(() => Promise.resolve()),
  stopProactiveRefresh: vi.fn(),
  fetchWithAuth: vi.fn(() => new Promise(() => {})),
  getValidToken: vi.fn(),
  scheduleProactiveRefresh: vi.fn(),
  writeRefreshToken: vi.fn(),
  readRefreshToken: vi.fn(() => Promise.resolve(null)),
  deleteRefreshToken: vi.fn(),
  TOKEN_EXPIRY_MS: 50 * 60 * 1000,
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
  clearAppCache: vi.fn(),
}));

vi.mock("../utils/metadata", () => ({
  clearAllMetadataCache: vi.fn(),
  wipePersistedMetadataCache: vi.fn(() => Promise.resolve()),
  wipePersistedMetadataCacheForUser: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../utils/sessionGuard", () => ({
  invalidateCurrentSession: vi.fn(() => {
    mocks.sessionId.value += 1;
  }),
  getCurrentSessionId: vi.fn(() => mocks.sessionId.value),
}));

vi.mock("./usePlayer", () => ({
  PLAYER_STOP_EVENT: "player-stop",
}));

export const mockedInvoke = vi.mocked(invoke);

export const mockedGetTelegramStatus = mocks.getTelegramStatus;

export const mockedRefreshTelegramProfile = mocks.refreshTelegramProfile;

export const mockedLogoutTelegram = mocks.logoutTelegram;

export const mockedStopProSyncWorker = vi.mocked(stopProSyncWorker);

export const mockedStartProSyncWorker = vi.mocked(startProSyncWorker);

export const mockedRevokeGoogleToken = vi.mocked(revokeGoogleToken);

export const mockedStopProactiveRefresh = vi.mocked(stopProactiveRefresh);

export const mockedReadRefreshToken = vi.mocked(readRefreshToken);

export const mockedDeleteRefreshToken = vi.mocked(deleteRefreshToken);

export const mockedWriteRefreshToken = vi.mocked(writeRefreshToken);

export const mockedScheduleProactiveRefresh = vi.mocked(scheduleProactiveRefresh);

export const mockedCaptureError = vi.mocked(captureError);

export const mockedWipeFileRowsForUser = vi.mocked(wipeFileRowsForUser);

export const mockedWipeUploadSessionsForUser = vi.mocked(wipeUploadSessionsForUser);

export const mockedWipeUploadFolderMapsForUser = vi.mocked(
  wipeUploadFolderMapsForUser,
);

export const mockedWipePersistedMetadataCache = vi.mocked(wipePersistedMetadataCache);

export const mockedWipePersistedMetadataCacheForUser = vi.mocked(
  wipePersistedMetadataCacheForUser,
);

export const mockedPurgeServiceWorkerByteCache = vi.mocked(
  purgeServiceWorkerByteCache,
);

export const mockedDiscardAllUploads = vi.mocked(discardAllUploads);

export const mockedClearAllMetadataCache = vi.mocked(clearAllMetadataCache);

export const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

export const telegramProfile: TelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: "Nguyen",
  fullName: "An Nguyen",
  username: "an",
  avatarDataUrl: "data:image/jpeg;base64,AAA",
};

export const telegramConnected: TelegramStatus = {
  available: true,
  connected: true,
  profile: telegramProfile,
};

export const telegramUnavailable: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

export const googleProfile = {
  name: "Google User",
  email: "g@example.com",
  picture: "https://example.com/g.jpg",
};

export function setTauriRuntime(enabled: boolean): void {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

export function resetStore(): void {
  useAuthStore.setState({
    isLoggedIn: false,
    isAuthHydrated: false,
    accessToken: null,
    userProfile: null,
    googleConnected: false,
    googleProfile: null,
    telegramAvailable: false,
    telegramConnected: false,
    telegramProfile: null,
    primaryProvider: null,
    activeAccountId: null,
  });
}

export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

export function invokedCommands(): string[] {
  return mockedInvoke.mock.calls.map((call) => call[0]);
}

export async function hydrateHook() {
  const rendered = renderHook(() => useAuth());
  await act(async () => {
    await flushMicrotasks();
  });
  return rendered;
}
