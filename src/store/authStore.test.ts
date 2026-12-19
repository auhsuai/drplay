// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { useAuthStore } from "./authStore";
import {
  telegramAccountId,
  telegramProfileToUserProfile,
} from "../utils/accountIds";
import { ACTIVE_ACCOUNT_KEY, PRIMARY_PROVIDER_KEY } from "../utils/storageKeys";
import type { TelegramProfile, TelegramStatus } from "../utils/telegram";

const telegramProfile: TelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: "Nguyen",
  fullName: "An Nguyen",
  username: "an",
  avatarDataUrl: "data:image/jpeg;base64,AAA",
};

const googleProfile = {
  name: "Google User",
  email: "g@example.com",
  picture: "https://example.com/g.jpg",
};

const telegramConnectedStatus: TelegramStatus = {
  available: true,
  connected: true,
  profile: telegramProfile,
};

const telegramUnavailable: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

function resetStore(): void {
  localStorage.clear();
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

beforeEach(() => {
  resetStore();
});

describe("authStore two-source session model", () => {
  it("connectTelegramSuccess first sets telegram primary, active account, derived profile and persists keys", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    const state = useAuthStore.getState();

    expect(state.isLoggedIn).toBe(true);
    expect(state.googleConnected).toBe(false);
    expect(state.telegramAvailable).toBe(true);
    expect(state.telegramConnected).toBe(true);
    expect(state.telegramProfile).toEqual(telegramProfile);
    expect(state.primaryProvider).toBe("telegram");
    expect(state.activeAccountId).toBe("telegram:42");
    expect(state.userProfile).toEqual(
      telegramProfileToUserProfile(telegramProfile),
    );
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("telegram");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("telegram:42");
  });

  it("derives empty email/picture for a Telegram profile without username/avatar", () => {
    useAuthStore.getState().connectTelegramSuccess({
      ...telegramProfile,
      username: null,
      avatarDataUrl: null,
    });

    expect(useAuthStore.getState().userProfile).toEqual({
      name: "An Nguyen",
      email: "",
      picture: "",
    });
  });

  it("connectTelegramSuccess with google primary stores telegramProfile without changing primary/active/userProfile", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setGoogleProfile(googleProfile);

    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(true);
    expect(next.primaryProvider).toBe("google");
    expect(next.activeAccountId).toBe("g@example.com");
    expect(next.userProfile).toEqual(googleProfile);
    expect(next.googleProfile).toEqual(googleProfile);
    expect(next.telegramConnected).toBe(true);
    expect(next.telegramProfile).toEqual(telegramProfile);
    expect(next.telegramAvailable).toBe(true);
  });

  it("connectGoogle after telegram primary keeps telegram primary/active/userProfile", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    const telegramUserProfile = useAuthStore.getState().userProfile;

    useAuthStore.getState().connectGoogle();
    useAuthStore.getState().setGoogleProfile(googleProfile);
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(true);
    expect(next.googleConnected).toBe(true);
    expect(next.googleProfile).toEqual(googleProfile);
    expect(next.primaryProvider).toBe("telegram");
    expect(next.activeAccountId).toBe("telegram:42");
    expect(next.userProfile).toEqual(telegramUserProfile);
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("telegram");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("telegram:42");
  });

  it("setGoogleProfile updates userProfile only when google is primary and fills a missing active account", () => {
    useAuthStore.getState().connectGoogle();
    expect(useAuthStore.getState().activeAccountId).toBeNull();

    useAuthStore.getState().setGoogleProfile(googleProfile);
    let state = useAuthStore.getState();
    expect(state.userProfile).toEqual(googleProfile);
    expect(state.activeAccountId).toBe("g@example.com");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("g@example.com");
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("google");

    // Cancel google profile change effect: switch primary to telegram by hand
    // is not a normal action, so test the gating directly via state setup.
    resetStore();
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    useAuthStore.getState().setGoogleProfile(googleProfile);
    state = useAuthStore.getState();
    expect(state.googleProfile).toEqual(googleProfile);
    expect(state.userProfile).toEqual(
      telegramProfileToUserProfile(telegramProfile),
    );
  });

  it("switchActiveAccount accepts only connected source accounts, persists, and leaves primary/userProfile unchanged", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setGoogleProfile(googleProfile);
    state.connectTelegramSuccess(telegramProfile);
    useAuthStore.setState({ primaryProvider: "google" });
    const googleUserProfile = useAuthStore.getState().userProfile;

    expect(
      useAuthStore.getState().switchActiveAccount(telegramAccountId(42)),
    ).toBe(true);
    const next = useAuthStore.getState();
    expect(next.activeAccountId).toBe("telegram:42");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("telegram:42");
    expect(next.primaryProvider).toBe("google");
    expect(next.userProfile).toEqual(googleUserProfile);

    expect(useAuthStore.getState().switchActiveAccount("g@example.com")).toBe(
      true,
    );
    expect(useAuthStore.getState().activeAccountId).toBe("g@example.com");

    expect(
      useAuthStore.getState().switchActiveAccount("other@example.com"),
    ).toBe(false);
    expect(useAuthStore.getState().switchActiveAccount("telegram:999")).toBe(
      false,
    );
    expect(useAuthStore.getState().activeAccountId).toBe("g@example.com");
  });

  it("switchActiveAccount rejects google account when google is not connected", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);

    expect(useAuthStore.getState().switchActiveAccount("g@example.com")).toBe(
      false,
    );
    expect(useAuthStore.getState().activeAccountId).toBe("telegram:42");
  });

  it("clearTelegramSource keeps google when primary is google (token/profile untouched)", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setAccessToken("tok-google");
    state.setGoogleProfile(googleProfile);
    state.connectTelegramSuccess(telegramProfile);

    useAuthStore.getState().clearTelegramSource();
    const next = useAuthStore.getState();

    expect(next.telegramConnected).toBe(false);
    expect(next.telegramProfile).toBeNull();
    expect(next.googleConnected).toBe(true);
    expect(next.accessToken).toBe("tok-google");
    expect(next.googleProfile).toEqual(googleProfile);
    expect(next.primaryProvider).toBe("google");
    expect(next.activeAccountId).toBe("g@example.com");
    expect(next.userProfile).toEqual(googleProfile);
    expect(next.isLoggedIn).toBe(true);
  });

  it("clearTelegramSource promotes google when primary was telegram", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    useAuthStore.getState().connectGoogle();
    useAuthStore.getState().setGoogleProfile(googleProfile);
    expect(useAuthStore.getState().primaryProvider).toBe("telegram");

    useAuthStore.getState().clearTelegramSource();
    const next = useAuthStore.getState();

    expect(next.primaryProvider).toBe("google");
    expect(next.activeAccountId).toBe("g@example.com");
    expect(next.userProfile).toEqual(googleProfile);
    expect(next.isLoggedIn).toBe(true);
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("google");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("g@example.com");
  });

  it("clearTelegramSource ends the session when google is not connected", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);

    useAuthStore.getState().clearTelegramSource();
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(false);
    expect(next.primaryProvider).toBeNull();
    expect(next.activeAccountId).toBeNull();
    expect(next.userProfile).toBeNull();
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBeNull();
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBeNull();
  });

  it("clearGoogleSource promotes telegram and keeps telegram state intact", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setAccessToken("tok-google");
    state.setGoogleProfile(googleProfile);
    state.connectTelegramSuccess(telegramProfile);

    useAuthStore.getState().clearGoogleSource();
    const next = useAuthStore.getState();

    expect(next.googleConnected).toBe(false);
    expect(next.googleProfile).toBeNull();
    expect(next.accessToken).toBeNull();
    expect(next.telegramConnected).toBe(true);
    expect(next.telegramProfile).toEqual(telegramProfile);
    expect(next.primaryProvider).toBe("telegram");
    expect(next.activeAccountId).toBe("telegram:42");
    expect(next.userProfile).toEqual(
      telegramProfileToUserProfile(telegramProfile),
    );
    expect(next.isLoggedIn).toBe(true);
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("telegram");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("telegram:42");
  });

  it("clearGoogleSource switches active from google account to telegram even when primary was telegram", () => {
    const state = useAuthStore.getState();
    state.connectTelegramSuccess(telegramProfile);
    state.connectGoogle();
    state.setGoogleProfile(googleProfile);
    state.switchActiveAccount("g@example.com");
    expect(useAuthStore.getState().activeAccountId).toBe("g@example.com");

    useAuthStore.getState().clearGoogleSource();
    const next = useAuthStore.getState();

    expect(next.primaryProvider).toBe("telegram");
    expect(next.activeAccountId).toBe("telegram:42");
    expect(next.isLoggedIn).toBe(true);
  });

  it("clearGoogleSource ends the session when telegram is not connected", () => {
    useAuthStore.getState().connectGoogle();
    useAuthStore.getState().setGoogleProfile(googleProfile);

    useAuthStore.getState().clearGoogleSource();
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(false);
    expect(next.primaryProvider).toBeNull();
    expect(next.activeAccountId).toBeNull();
    expect(next.userProfile).toBeNull();
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBeNull();
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBeNull();
  });

  it("hydrateAuthSources restores google+telegram session and persisted primary/active", () => {
    localStorage.setItem(PRIMARY_PROVIDER_KEY, "telegram");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");

    useAuthStore.getState().hydrateAuthSources({
      hasGoogleToken: true,
      googleEmail: "g@example.com",
      telegramStatus: telegramConnectedStatus,
    });
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(true);
    expect(next.googleConnected).toBe(true);
    expect(next.googleProfile).toBeNull();
    expect(next.telegramAvailable).toBe(true);
    expect(next.telegramConnected).toBe(true);
    expect(next.telegramProfile).toEqual(telegramProfile);
    expect(next.primaryProvider).toBe("telegram");
    expect(next.activeAccountId).toBe("telegram:42");
    expect(next.userProfile).toEqual(
      telegramProfileToUserProfile(telegramProfile),
    );
  });

  it("hydrateAuthSources defaults google primary and active email for an old google-only session", () => {
    useAuthStore.getState().hydrateAuthSources({
      hasGoogleToken: true,
      googleEmail: "old@example.com",
      telegramStatus: telegramUnavailable,
    });
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(true);
    expect(next.googleConnected).toBe(true);
    expect(next.primaryProvider).toBe("google");
    expect(next.activeAccountId).toBe("old@example.com");
    expect(next.telegramAvailable).toBe(false);
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBe("google");
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBe("old@example.com");
  });

  it("hydrateAuthSources drops a persisted source/account that is no longer connected", () => {
    localStorage.setItem(PRIMARY_PROVIDER_KEY, "google");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "old@example.com");

    useAuthStore.getState().hydrateAuthSources({
      hasGoogleToken: false,
      googleEmail: null,
      telegramStatus: telegramConnectedStatus,
    });
    const next = useAuthStore.getState();

    expect(next.primaryProvider).toBe("telegram");
    expect(next.activeAccountId).toBe("telegram:42");
    expect(next.isLoggedIn).toBe(true);
  });

  it("hydrateAuthSources clears persisted keys when no source is connected", () => {
    localStorage.setItem(PRIMARY_PROVIDER_KEY, "google");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "old@example.com");

    useAuthStore.getState().hydrateAuthSources({
      hasGoogleToken: false,
      googleEmail: null,
      telegramStatus: telegramUnavailable,
    });
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(false);
    expect(next.primaryProvider).toBeNull();
    expect(next.activeAccountId).toBeNull();
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBeNull();
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBeNull();
  });

  it("applyTelegramStatus updates profile and derived userProfile while telegram is primary", () => {
    useAuthStore.getState().connectTelegramSuccess(telegramProfile);
    const updated = {
      ...telegramProfile,
      fullName: "An Updated",
      avatarDataUrl: "data:image/jpeg;base64,BBB",
    };

    useAuthStore.getState().applyTelegramStatus({
      available: true,
      connected: true,
      profile: updated,
    });
    const next = useAuthStore.getState();

    expect(next.telegramProfile).toEqual(updated);
    expect(next.userProfile).toEqual(telegramProfileToUserProfile(updated));
  });

  it("applyTelegramStatus connected=false clears telegram and recomputes primary/active from google", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setGoogleProfile(googleProfile);
    state.connectTelegramSuccess(telegramProfile);

    useAuthStore.getState().applyTelegramStatus({
      available: true,
      connected: false,
      profile: null,
    });
    const next = useAuthStore.getState();

    expect(next.telegramConnected).toBe(false);
    expect(next.telegramProfile).toBeNull();
    expect(next.primaryProvider).toBe("google");
    expect(next.activeAccountId).toBe("g@example.com");
    expect(next.userProfile).toEqual(googleProfile);
    expect(next.isLoggedIn).toBe(true);
  });

  it("resetAuthSession clears all sources, profile and persisted keys", () => {
    const state = useAuthStore.getState();
    state.connectGoogle();
    state.setAccessToken("tok");
    state.setUserProfile(googleProfile);
    state.connectTelegramSuccess(telegramProfile);

    useAuthStore.getState().resetAuthSession();
    const next = useAuthStore.getState();

    expect(next.isLoggedIn).toBe(false);
    expect(next.accessToken).toBeNull();
    expect(next.userProfile).toBeNull();
    expect(next.googleConnected).toBe(false);
    expect(next.googleProfile).toBeNull();
    expect(next.telegramAvailable).toBe(false);
    expect(next.telegramConnected).toBe(false);
    expect(next.telegramProfile).toBeNull();
    expect(next.primaryProvider).toBeNull();
    expect(next.activeAccountId).toBeNull();
    expect(localStorage.getItem(PRIMARY_PROVIDER_KEY)).toBeNull();
    expect(localStorage.getItem(ACTIVE_ACCOUNT_KEY)).toBeNull();
  });
});
