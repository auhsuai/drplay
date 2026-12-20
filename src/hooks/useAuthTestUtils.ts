import { vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { invalidateCurrentSession } from "../utils/sessionGuard";
import { revokeGoogleToken, stopProactiveRefresh, scheduleProactiveRefresh, writeRefreshToken, readRefreshToken, deleteRefreshToken } from "../utils/apiClient";
import { clearAllMetadataCache, wipePersistedMetadataCache } from "../utils/metadata";
import { captureError } from "../utils/errorLog";
import { fetchWithAuth } from "../utils/apiClient";
import { startProSyncWorker, stopProSyncWorker, setTokenRefreshHandler, updateWorkerToken, triggerProSync } from "../utils/proSyncManager";

const authState = vi.hoisted(() => ({
  isLoggedIn: false,
  isAuthHydrated: false,
  accessToken: null as string | null,
  userProfile: null,
  googleConnected: false,
  googleProfile: null,
  telegramAvailable: false,
  telegramConnected: false,
  telegramProfile: null,
  primaryProvider: null as "google" | "telegram" | null,
  activeAccountId: null as string | null,
  setIsLoggedIn: vi.fn(),
  setAccessToken: vi.fn(),
  setUserProfile: vi.fn(),
  setIsAuthHydrated: vi.fn(),
  setGoogleProfile: vi.fn(),
  hydrateAuthSources: vi.fn(),
  connectGoogle: vi.fn(),
  connectTelegramSuccess: vi.fn(),
  applyTelegramStatus: vi.fn(),
  clearGoogleSource: vi.fn(),
  clearTelegramSource: vi.fn(),
  resetAuthSession: vi.fn(),
  switchActiveAccount: vi.fn(),
}));

export { authState };

// Session-generation counter shared by the mocked sessionGuard pair: logout
// increments it, so tests can drive real "session changed" behavior.
const sessionGuardState = vi.hoisted(() => ({ id: 0 }));

export { sessionGuardState };

// Logout DB-teardown mocks (hoisted so the vi.mock factories below can close
// over them; direct method references like db.syncState.delete would trip
// @typescript-eslint/unbound-method).
const {
  mockedSyncStateDelete,
  mockedWipeFileRowsForUser,
  mockedWipePersistedMetadataCache,
  mockedWipeUploadSessionsForUser,
  mockedWipeUploadFolderMapsForUser,
  mockedDiscardAllUploads,
} = vi.hoisted(() => ({
  mockedSyncStateDelete: vi.fn(() => Promise.resolve()),
  mockedWipeFileRowsForUser: vi.fn<(email: string) => Promise<void>>(() =>
    Promise.resolve(),
  ),
  mockedWipePersistedMetadataCache: vi.fn(() => Promise.resolve()),
  mockedWipeUploadSessionsForUser: vi.fn<(email: string) => Promise<void>>(() =>
    Promise.resolve(),
  ),
  mockedWipeUploadFolderMapsForUser: vi.fn<(email: string) => Promise<void>>(
    () => Promise.resolve(),
  ),
  mockedDiscardAllUploads: vi.fn(),
}));

export { mockedSyncStateDelete, mockedWipeFileRowsForUser, mockedWipePersistedMetadataCache, mockedWipeUploadSessionsForUser, mockedWipeUploadFolderMapsForUser, mockedDiscardAllUploads };

vi.mock("../db/db", () => ({
  db: {
    files: { clear: vi.fn(() => Promise.resolve()) },
    syncState: { delete: mockedSyncStateDelete },
  },
}));

vi.mock("../db/fileRows", () => ({
  wipeFileRowsForUser: mockedWipeFileRowsForUser,
}));

// P11: db.uploadSessions holds the resumable session URI (a write credential),
// so logout wipes it per account; the queue's in-memory jobs go away with it.
vi.mock("../utils/uploadSessionStore", () => ({
  wipeUploadSessionsForUser: mockedWipeUploadSessionsForUser,
}));

vi.mock("../utils/uploadQueue", () => ({
  discardAllUploads: mockedDiscardAllUploads,
}));

// P12d: the folder map a folder upload writes lives in plain kv with no account
// column, so logout needs its own scoped wipe for it.
vi.mock("../utils/uploadFolderMapStore", () => ({
  wipeUploadFolderMapsForUser: mockedWipeUploadFolderMapsForUser,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => () => {}),
}));

vi.mock("../store/authStore", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector(authState),
}));

vi.mock("../utils/proSyncManager", () => ({
  startProSyncWorker: vi.fn(),
  stopProSyncWorker: vi.fn(),
  setTokenRefreshHandler: vi.fn(),
  updateWorkerToken: vi.fn(),
  triggerProSync: vi.fn(),
}));

vi.mock("../utils/sessionGuard", () => ({
  invalidateCurrentSession: vi.fn(() => {
    sessionGuardState.id += 1;
  }),
  getCurrentSessionId: vi.fn(() => sessionGuardState.id),
}));

vi.mock("../utils/apiClient", () => ({
  revokeGoogleToken: vi.fn(),
  stopProactiveRefresh: vi.fn(),
  fetchWithAuth: vi.fn(),
  getValidToken: vi.fn(),
  scheduleProactiveRefresh: vi.fn(),
  writeRefreshToken: vi.fn(),
  readRefreshToken: vi.fn(),
  deleteRefreshToken: vi.fn(),
  TOKEN_EXPIRY_MS: 50 * 60 * 1000,
}));

vi.mock("../utils/cache", () => ({
  CLEAR_LOCAL_CACHE_CMD: "clear_local_cache",
  clearAppCache: vi.fn(),
}));

vi.mock("../utils/metadata", () => ({
  // Mirrors the real async contract: wipePersistedMetadataCache resolves a
  // Promise, and handleLogout attaches .catch to it.
  clearAllMetadataCache: vi.fn(),
  wipePersistedMetadataCache: mockedWipePersistedMetadataCache,
}));

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("./usePlayer", () => ({
  PLAYER_STOP_EVENT: "player-stop",
}));

export const mockedInvoke = vi.mocked(invoke);

export const mockedListen = vi.mocked(listen);

export const mockedInvalidateCurrentSession = vi.mocked(invalidateCurrentSession);

export const mockedRevokeGoogleToken = vi.mocked(revokeGoogleToken);

export const mockedStopProactiveRefresh = vi.mocked(stopProactiveRefresh);

export const mockedClearAllMetadataCache = vi.mocked(clearAllMetadataCache);

export const mockedWipePersistedMetadataCacheHoisted = vi.mocked(
  wipePersistedMetadataCache,
);

export const mockedCaptureError = vi.mocked(captureError);

export const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

export const mockedStartProSyncWorker = vi.mocked(startProSyncWorker);

export const mockedStopProSyncWorker = vi.mocked(stopProSyncWorker);

export const mockedSetTokenRefreshHandler = vi.mocked(setTokenRefreshHandler);

export const mockedScheduleProactiveRefresh = vi.mocked(scheduleProactiveRefresh);

export const mockedUpdateWorkerToken = vi.mocked(updateWorkerToken);

export const mockedTriggerProSync = vi.mocked(triggerProSync);

export const mockedWriteRefreshToken = vi.mocked(writeRefreshToken);

export const mockedReadRefreshToken = vi.mocked(readRefreshToken);

export const mockedDeleteRefreshToken = vi.mocked(deleteRefreshToken);

export const invokedCommands = (): string[] =>
  mockedInvoke.mock.calls.map((call) => call[0]);

// Fake only timers (never setImmediate) so React's scheduler keeps flushing
// on the real event loop while the poll/debounce timers stay controllable.
export const FAKE_TIMERS_TOFAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

export const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
