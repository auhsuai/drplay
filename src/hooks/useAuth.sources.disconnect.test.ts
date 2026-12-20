// @vitest-environment jsdom
import { mocks, mockedInvoke, mockedGetTelegramStatus, mockedRefreshTelegramProfile, mockedLogoutTelegram, mockedStopProSyncWorker, mockedStartProSyncWorker, mockedRevokeGoogleToken, mockedStopProactiveRefresh, mockedReadRefreshToken, mockedDeleteRefreshToken, mockedWriteRefreshToken, mockedScheduleProactiveRefresh, mockedCaptureError, mockedWipeFileRowsForUser, mockedWipeUploadSessionsForUser, mockedWipeUploadFolderMapsForUser, mockedWipePersistedMetadataCache, mockedWipePersistedMetadataCacheForUser, mockedPurgeServiceWorkerByteCache, mockedDiscardAllUploads, mockedClearAllMetadataCache, mockedFetchWithAuth, telegramProfile, telegramConnected, telegramUnavailable, googleProfile, setTauriRuntime, resetStore, flushMicrotasks, invokedCommands, hydrateHook } from "./useAuthSourcesTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../store/authStore";
import { ACCESS_TOKEN_KEY, ACTIVE_ACCOUNT_KEY, PRIMARY_PROVIDER_KEY, TOKEN_TIME_KEY, USER_EMAIL_KEY } from "../utils/storageKeys";
import type { TelegramStatus } from "../utils/telegram";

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
