// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useAuth } from "./useAuth";
import { useAuthStore } from "../store/authStore";
import {
  readRefreshToken,
  deleteRefreshToken,
  revokeGoogleToken,
  scheduleProactiveRefresh,
  stopProactiveRefresh,
  fetchWithAuth,
  writeRefreshToken,
} from "../utils/apiClient";
import {
  clearAllMetadataCache,
  wipePersistedMetadataCache,
  wipePersistedMetadataCacheForUser,
} from "../utils/metadata";
import { captureError } from "../utils/errorLog";
import { wipeFileRowsForUser } from "../db/fileRows";
import { wipeUploadSessionsForUser } from "../utils/uploadSessionStore";
import { wipeUploadFolderMapsForUser } from "../utils/uploadFolderMapStore";
import { discardAllUploads } from "../utils/uploadQueue";
import { startProSyncWorker, stopProSyncWorker } from "../utils/proSyncManager";
import { purgeServiceWorkerByteCache } from "../utils/swByteCachePurge";
import {
  ACCESS_TOKEN_KEY,
  ACTIVE_ACCOUNT_KEY,
  PRIMARY_PROVIDER_KEY,
  TOKEN_TIME_KEY,
  USER_EMAIL_KEY,
} from "../utils/storageKeys";
import type { TelegramProfile, TelegramStatus } from "../utils/telegram";

const mocks = vi.hoisted(() => ({
  sessionId: { value: 0 },
  getTelegramStatus: vi.fn(),
  refreshTelegramProfile: vi.fn(),
  logoutTelegram: vi.fn(),
  wipeSyncStateDelete: vi.fn(() => Promise.resolve()),
  clearFullSyncCheckpoint: vi.fn(() => Promise.resolve()),
}));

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

const mockedInvoke = vi.mocked(invoke);
const mockedGetTelegramStatus = mocks.getTelegramStatus;
const mockedRefreshTelegramProfile = mocks.refreshTelegramProfile;
const mockedLogoutTelegram = mocks.logoutTelegram;
const mockedStopProSyncWorker = vi.mocked(stopProSyncWorker);
const mockedStartProSyncWorker = vi.mocked(startProSyncWorker);
const mockedRevokeGoogleToken = vi.mocked(revokeGoogleToken);
const mockedStopProactiveRefresh = vi.mocked(stopProactiveRefresh);
const mockedReadRefreshToken = vi.mocked(readRefreshToken);
const mockedDeleteRefreshToken = vi.mocked(deleteRefreshToken);
const mockedWriteRefreshToken = vi.mocked(writeRefreshToken);
const mockedScheduleProactiveRefresh = vi.mocked(scheduleProactiveRefresh);
const mockedCaptureError = vi.mocked(captureError);
const mockedWipeFileRowsForUser = vi.mocked(wipeFileRowsForUser);
const mockedWipeUploadSessionsForUser = vi.mocked(wipeUploadSessionsForUser);
const mockedWipeUploadFolderMapsForUser = vi.mocked(
  wipeUploadFolderMapsForUser,
);
const mockedWipePersistedMetadataCache = vi.mocked(wipePersistedMetadataCache);
const mockedWipePersistedMetadataCacheForUser = vi.mocked(
  wipePersistedMetadataCacheForUser,
);
const mockedPurgeServiceWorkerByteCache = vi.mocked(
  purgeServiceWorkerByteCache,
);
const mockedDiscardAllUploads = vi.mocked(discardAllUploads);
const mockedClearAllMetadataCache = vi.mocked(clearAllMetadataCache);
const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

const telegramProfile: TelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: "Nguyen",
  fullName: "An Nguyen",
  username: "an",
  avatarDataUrl: "data:image/jpeg;base64,AAA",
};

const telegramConnected: TelegramStatus = {
  available: true,
  connected: true,
  profile: telegramProfile,
};

const telegramUnavailable: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

const googleProfile = {
  name: "Google User",
  email: "g@example.com",
  picture: "https://example.com/g.jpg",
};

function setTauriRuntime(enabled: boolean): void {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

function resetStore(): void {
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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function invokedCommands(): string[] {
  return mockedInvoke.mock.calls.map((call) => call[0]);
}

async function hydrateHook() {
  const rendered = renderHook(() => useAuth());
  await act(async () => {
    await flushMicrotasks();
  });
  return rendered;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetStore();
  mocks.sessionId.value = 0;
  setTauriRuntime(true);
  mockedInvoke.mockImplementation(() => Promise.resolve(undefined));
  mockedGetTelegramStatus.mockResolvedValue(telegramUnavailable);
  mockedRefreshTelegramProfile.mockResolvedValue(telegramUnavailable);
  mockedLogoutTelegram.mockResolvedValue({
    available: true,
    connected: false,
    profile: null,
  });
  mockedReadRefreshToken.mockResolvedValue(null);
  mockedFetchWithAuth.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  cleanup();
  setTauriRuntime(false);
});

describe("useAuth two-source hydration", () => {
  it("waits for telegram_status before marking auth hydrated and loads cached telegram profile", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(TOKEN_TIME_KEY, String(Date.now()));
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    let resolveStatus: (status: TelegramStatus) => void = () => {};
    mockedGetTelegramStatus.mockImplementationOnce(
      () =>
        new Promise<TelegramStatus>((resolve) => {
          resolveStatus = resolve;
        }),
    );
    mockedRefreshTelegramProfile.mockImplementationOnce(
      () => new Promise<TelegramStatus>(() => {}),
    );

    const { result } = renderHook(() => useAuth());
    expect(useAuthStore.getState().isAuthHydrated).toBe(false);

    await act(async () => {
      resolveStatus(telegramConnected);
      await flushMicrotasks();
    });

    const state = useAuthStore.getState();
    expect(state.isAuthHydrated).toBe(true);
    expect(result.current.isAuthHydrated).toBe(true);
    expect(state.isLoggedIn).toBe(true);
    expect(state.accessToken).toBe("tok-google");
    expect(state.googleConnected).toBe(true);
    expect(state.telegramConnected).toBe(true);
    expect(state.telegramProfile).toEqual(telegramProfile);
    expect(state.primaryProvider).toBe("google");
    expect(state.activeAccountId).toBe("g@example.com");
    expect(mockedRefreshTelegramProfile).toHaveBeenCalledTimes(1);
    expect(mockedScheduleProactiveRefresh).toHaveBeenCalled();
  });

  it("hydrates a telegram-only session with derived profile and refreshes profile/avatar in background", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    const updatedProfile: TelegramProfile = {
      ...telegramProfile,
      fullName: "An Refreshed",
      username: "an_new",
      avatarDataUrl: "data:image/jpeg;base64,BBB",
    };
    let resolveRefresh: (status: TelegramStatus) => void = () => {};
    mockedRefreshTelegramProfile.mockImplementationOnce(
      () =>
        new Promise<TelegramStatus>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const { result } = await hydrateHook();
    let state = useAuthStore.getState();
    expect(state.isAuthHydrated).toBe(true);
    expect(state.isLoggedIn).toBe(true);
    expect(result.current.isLoggedIn).toBe(true);
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
    expect(state.userProfile).toEqual({
      name: "An Nguyen",
      email: "@an",
      picture: "data:image/jpeg;base64,AAA",
    });
    expect(mockedRefreshTelegramProfile).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRefresh({
        available: true,
        connected: true,
        profile: updatedProfile,
      });
      await flushMicrotasks();
    });

    state = useAuthStore.getState();
    expect(state.telegramProfile).toEqual(updatedProfile);
    expect(state.userProfile).toEqual({
      name: "An Refreshed",
      email: "@an_new",
      picture: "data:image/jpeg;base64,BBB",
    });
    expect(state.isLoggedIn).toBe(true);
  });

  it("keeps the telegram session when background refresh fails (network/avatar error)", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockRejectedValueOnce(
      new Error("network down"),
    );

    await hydrateHook();

    const state = useAuthStore.getState();
    expect(state.isLoggedIn).toBe(true);
    expect(state.telegramConnected).toBe(true);
    expect(state.telegramProfile).toEqual(telegramProfile);
    expect(
      mockedCaptureError.mock.calls.some(([entry]) =>
        entry.message.includes("Telegram profile refresh failed"),
      ),
    ).toBe(true);
  });

  it("clears telegram state and recomputes session when background refresh reports connected=false", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockResolvedValueOnce({
      available: true,
      connected: false,
      profile: null,
    });

    await hydrateHook();

    const state = useAuthStore.getState();
    expect(state.telegramConnected).toBe(false);
    expect(state.telegramProfile).toBeNull();
    expect(state.isLoggedIn).toBe(false);
    expect(state.primaryProvider).toBeNull();
    expect(state.activeAccountId).toBeNull();
    expect(state.userProfile).toBeNull();
  });

  it("marks hydrated without calling telegram_status outside the Tauri runtime", () => {
    setTauriRuntime(false);

    const { result } = renderHook(() => useAuth());

    expect(useAuthStore.getState().isAuthHydrated).toBe(true);
    expect(result.current.isLoggedIn).toBe(false);
    expect(mockedGetTelegramStatus).not.toHaveBeenCalled();
    expect(useAuthStore.getState().telegramAvailable).toBe(false);
  });

  it("handles unavailable telegram status quietly when Tauri reports unavailable", async () => {
    mockedGetTelegramStatus.mockResolvedValue({
      available: false,
      connected: false,
      profile: null,
    });

    const { result } = await hydrateHook();

    expect(useAuthStore.getState().isAuthHydrated).toBe(true);
    expect(result.current.isLoggedIn).toBe(false);
    expect(useAuthStore.getState().telegramAvailable).toBe(false);
  });
});

describe("useAuth connectTelegramSuccess and switchActiveAccount", () => {
  it("connectTelegramSuccess from LoginScreen starts a telegram session when logged out", async () => {
    setTauriRuntime(false);
    const { result } = renderHook(() => useAuth());
    await act(async () => {
      await flushMicrotasks();
    });

    act(() => {
      result.current.connectTelegramSuccess(telegramProfile);
    });

    const state = useAuthStore.getState();
    expect(state.isLoggedIn).toBe(true);
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
    expect(state.userProfile).toEqual({
      name: "An Nguyen",
      email: "@an",
      picture: "data:image/jpeg;base64,AAA",
    });
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("telegram");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("telegram:42");
  });

  it("connectTelegramSuccess with google primary keeps google primary/active/userProfile", async () => {
    setTauriRuntime(false);
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    const { result } = renderHook(() => useAuth());
    await act(async () => {
      await flushMicrotasks();
    });
    act(() => {
      useAuthStore.getState().setGoogleProfile(googleProfile);
    });
    expect(useAuthStore.getState().userProfile).toEqual(googleProfile);

    act(() => {
      result.current.connectTelegramSuccess(telegramProfile);
    });

    const state = useAuthStore.getState();
    expect(state.primaryProvider).toBe("google");
    expect(state.activeAccountId).toBe("g@example.com");
    expect(state.userProfile).toEqual(googleProfile);
    expect(state.telegramConnected).toBe(true);
    expect(state.telegramProfile).toEqual(telegramProfile);
  });

  it("switchActiveAccount switches among connected accounts and rejects unknown ones", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );

    const { result } = await hydrateHook();
    expect(useAuthStore.getState().primaryProvider).toBe("google");

    let switched = false;
    act(() => {
      switched = result.current.switchActiveAccount("telegram:42");
    });
    expect(switched).toBe(true);
    expect(useAuthStore.getState().activeAccountId).toBe("telegram:42");
    expect(useAuthStore.getState().primaryProvider).toBe("google");

    act(() => {
      switched = result.current.switchActiveAccount("nobody@example.com");
    });
    expect(switched).toBe(false);
    expect(useAuthStore.getState().activeAccountId).toBe("telegram:42");
  });
});

describe("useAuth source disconnects and full logout", () => {
  it("disconnectTelegram calls logoutTelegram, clears telegram state, and keeps google token/profile", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(TOKEN_TIME_KEY, String(Date.now()));
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );

    const { result } = await hydrateHook();
    act(() => {
      useAuthStore.getState().setGoogleProfile(googleProfile);
    });
    expect(useAuthStore.getState().primaryProvider).toBe("google");

    await act(async () => {
      await result.current.disconnectTelegram();
    });

    expect(mockedLogoutTelegram).toHaveBeenCalledTimes(1);
    const state = useAuthStore.getState();
    expect(state.telegramConnected).toBe(false);
    expect(state.telegramProfile).toBeNull();
    expect(state.googleConnected).toBe(true);
    expect(state.accessToken).toBe("tok-google");
    expect(state.googleProfile).toEqual(googleProfile);
    expect(state.userProfile).toEqual(googleProfile);
    expect(state.primaryProvider).toBe("google");
    expect(state.activeAccountId).toBe("g@example.com");
    expect(state.isLoggedIn).toBe(true);
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBe("tok-google");
    expect(localStorage.getItem(USER_EMAIL_KEY)).toBe("g@example.com");
  });

  it("disconnectTelegram still clears frontend state and logs a warn when logoutTelegram rejects", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    mockedLogoutTelegram.mockRejectedValueOnce(new Error("backend down"));
    const { result } = await hydrateHook();
    expect(useAuthStore.getState().primaryProvider).toBe("telegram");

    await act(async () => {
      await result.current.disconnectTelegram();
    });

    const state = useAuthStore.getState();
    expect(state.telegramConnected).toBe(false);
    expect(state.telegramProfile).toBeNull();
    expect(state.isLoggedIn).toBe(false);
    expect(state.primaryProvider).toBeNull();
    expect(
      mockedCaptureError.mock.calls.some(([entry]) =>
        entry.message.includes("Telegram logout failed"),
      ),
    ).toBe(true);
  });

  it("disconnectTelegram promotes google when telegram was primary and google is connected", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    localStorage.setItem(PRIMARY_PROVIDER_KEY, "telegram");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    const { result } = await hydrateHook();
    act(() => {
      useAuthStore.getState().setGoogleProfile(googleProfile);
    });
    expect(useAuthStore.getState().primaryProvider).toBe("telegram");

    await act(async () => {
      await result.current.disconnectTelegram();
    });

    const state = useAuthStore.getState();
    expect(state.primaryProvider).toBe("google");
    expect(state.activeAccountId).toBe("g@example.com");
    expect(state.userProfile).toEqual(googleProfile);
    expect(state.isLoggedIn).toBe(true);
    expect(state.accessToken).toBe("tok-google");
  });

  it("disconnectGoogle keeps telegram session/data and never calls logoutTelegram or onLogoutExt", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(TOKEN_TIME_KEY, String(Date.now()));
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    mockedReadRefreshToken.mockResolvedValue("rt-google");
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    const { result } = await hydrateHook();
    act(() => {
      useAuthStore.getState().connectGoogle();
      useAuthStore.getState().setGoogleProfile(googleProfile);
    });

    await act(async () => {
      await result.current.disconnectGoogle();
    });

    expect(mockedLogoutTelegram).not.toHaveBeenCalled();
    const state = useAuthStore.getState();
    expect(state.googleConnected).toBe(false);
    expect(state.googleProfile).toBeNull();
    expect(state.accessToken).toBeNull();
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
    expect(state.telegramConnected).toBe(true);
    expect(state.telegramProfile).toEqual(telegramProfile);
    expect(state.isLoggedIn).toBe(true);
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(localStorage.getItem(USER_EMAIL_KEY)).toBeNull();
    expect(mockedRevokeGoogleToken).toHaveBeenCalledWith("tok-google");
    expect(mockedRevokeGoogleToken).toHaveBeenCalledWith("rt-google");
    expect(mockedDeleteRefreshToken).toHaveBeenCalled();
    expect(mockedStopProactiveRefresh).toHaveBeenCalled();
    expect(mockedStopProSyncWorker).toHaveBeenCalled();
    expect(mockedPurgeServiceWorkerByteCache).toHaveBeenCalled();
    expect(mockedWipeFileRowsForUser).toHaveBeenCalledWith("g@example.com");
    expect(mockedWipeUploadSessionsForUser).toHaveBeenCalledWith(
      "g@example.com",
    );
    expect(mockedWipeUploadFolderMapsForUser).toHaveBeenCalledWith(
      "g@example.com",
    );
    expect(mockedWipePersistedMetadataCacheForUser).toHaveBeenCalledWith(
      "g@example.com",
    );
    expect(mockedWipePersistedMetadataCache).not.toHaveBeenCalled();
    expect(mockedClearAllMetadataCache).toHaveBeenCalled();
    expect(mockedDiscardAllUploads).toHaveBeenCalled();
    expect(invokedCommands()).toContain("clear_local_cache");
    expect(invokedCommands()).toContain("stream_proxy_clear_token");
  });

  it("disconnectGoogle without a telegram connection performs the full logout cleanup", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    mockedInvoke.mockResolvedValue(undefined);
    const { result } = await hydrateHook();
    expect(useAuthStore.getState().primaryProvider).toBe("google");

    await act(async () => {
      await result.current.disconnectGoogle();
    });

    expect(mockedLogoutTelegram).not.toHaveBeenCalled();
    expect(invokedCommands()).toContain("clear_local_cache");
    expect(invokedCommands()).toContain("stream_proxy_clear_token");
    const state = useAuthStore.getState();
    expect(state.isLoggedIn).toBe(false);
    expect(state.accessToken).toBeNull();
    expect(state.primaryProvider).toBeNull();
    expect(state.activeAccountId).toBeNull();
  });

  it("handleLogout logs out all sources including telegram and clears every auth field/key", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    localStorage.setItem(USER_EMAIL_KEY, "g@example.com");
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    const { result } = await hydrateHook();

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedLogoutTelegram).toHaveBeenCalledTimes(1);
    const state = useAuthStore.getState();
    expect(state.isLoggedIn).toBe(false);
    expect(state.accessToken).toBeNull();
    expect(state.userProfile).toBeNull();
    expect(state.googleConnected).toBe(false);
    expect(state.googleProfile).toBeNull();
    expect(state.telegramConnected).toBe(false);
    expect(state.telegramProfile).toBeNull();
    expect(state.primaryProvider).toBeNull();
    expect(state.activeAccountId).toBeNull();
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBeNull();
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBeNull();
  });

  it("handleLogout does not call logoutTelegram when telegram is not connected (old logout contract)", async () => {
    localStorage.setItem(ACCESS_TOKEN_KEY, "tok-google");
    const { result } = await hydrateHook();

    await act(async () => {
      await result.current.handleLogout();
    });

    expect(mockedLogoutTelegram).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isLoggedIn).toBe(false);
  });
});

describe("useAuth connectGoogleAccount (Settings connect Google)", () => {
  it("connects google while telegram is primary without changing primary/active/userProfile", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    const { result } = await hydrateHook();
    expect(useAuthStore.getState().primaryProvider).toBe("telegram");
    expect(useAuthStore.getState().activeAccountId).toBe("telegram:42");
    const telegramUserProfile = useAuthStore.getState().userProfile;
    expect(mockedStartProSyncWorker).not.toHaveBeenCalled();

    mockedInvoke.mockImplementation((command: string) => {
      if (command === "login_google_native") {
        return Promise.resolve({
          access_token: "tok-new",
          refresh_token: "rt-new",
          expires_in: 3600,
        });
      }
      return Promise.resolve(undefined);
    });

    let token: unknown;
    await act(async () => {
      token = await result.current.connectGoogleAccount();
      await flushMicrotasks();
    });

    expect(token).toMatchObject({ access_token: "tok-new" });
    expect(localStorage.getItem(ACCESS_TOKEN_KEY)).toBe("tok-new");
    expect(mockedWriteRefreshToken).toHaveBeenCalledWith("rt-new");
    expect(mockedScheduleProactiveRefresh).toHaveBeenCalled();
    const state = useAuthStore.getState();
    expect(state.googleConnected).toBe(true);
    expect(state.accessToken).toBe("tok-new");
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
    expect(state.userProfile).toEqual(telegramUserProfile);
    expect(state.isLoggedIn).toBe(true);
    // Background pro-sync worker starts for the newly-connected Google source
    // even though isLoggedIn was already true.
    expect(mockedStartProSyncWorker).toHaveBeenCalledWith("tok-new");
  });

  it("reports native login failures through onError without dropping the Telegram session", async () => {
    mockedGetTelegramStatus.mockResolvedValue(telegramConnected);
    mockedRefreshTelegramProfile.mockImplementation(
      () => new Promise<TelegramStatus>(() => {}),
    );
    const { result } = await hydrateHook();
    mockedInvoke.mockRejectedValueOnce("User cancelled authorization");
    const onError = vi.fn();

    let token: unknown;
    await act(async () => {
      token = await result.current.connectGoogleAccount(onError);
      await flushMicrotasks();
    });

    expect(token).toBeNull();
    expect(onError).toHaveBeenCalledWith("User cancelled authorization");
    const state = useAuthStore.getState();
    expect(state.googleConnected).toBe(false);
    expect(state.telegramConnected).toBe(true);
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
  });
});
