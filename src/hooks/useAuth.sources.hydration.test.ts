// @vitest-environment jsdom
import { mocks, mockedInvoke, mockedGetTelegramStatus, mockedRefreshTelegramProfile, mockedLogoutTelegram, mockedReadRefreshToken, mockedScheduleProactiveRefresh, mockedCaptureError, mockedFetchWithAuth, telegramProfile, telegramConnected, telegramUnavailable, googleProfile, setTauriRuntime, resetStore, flushMicrotasks, hydrateHook } from "./useAuthSourcesTestUtils";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "./useAuth";
import { useAuthStore } from "../store/authStore";
import { ACCESS_TOKEN_KEY, ACTIVE_ACCOUNT_KEY, PRIMARY_PROVIDER_KEY, TOKEN_TIME_KEY, USER_EMAIL_KEY } from "../utils/storageKeys";
import type { TelegramProfile, TelegramStatus } from "../utils/telegram";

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
