import { create } from "zustand";
import type { UserProfile } from "../types";
import type { TelegramProfile, TelegramStatus } from "../utils/telegram";
import {
  type AuthProvider,
  isGoogleAccountId,
  isTelegramAccountId,
  telegramAccountId,
  telegramProfileToUserProfile,
} from "../utils/accountIds";
import {
  ACTIVE_ACCOUNT_KEY,
  DEFAULT_USER_EMAIL,
  PRIMARY_PROVIDER_KEY,
  USER_EMAIL_KEY,
  safeLocalStorageGet,
  safeLocalStorageRemove,
  safeLocalStorageSet,
} from "../utils/storageKeys";

const STORE_SOURCE = "authStore";

function readStoredPrimary(): AuthProvider | null {
  const raw = safeLocalStorageGet(
    PRIMARY_PROVIDER_KEY,
    "primary-provider-read",
    STORE_SOURCE,
  );
  return raw === "google" || raw === "telegram" ? raw : null;
}

function readStoredActive(): string | null {
  const raw = safeLocalStorageGet(
    ACTIVE_ACCOUNT_KEY,
    "active-account-read",
    STORE_SOURCE,
  );
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readStoredGoogleEmail(): string | null {
  const raw = safeLocalStorageGet(
    USER_EMAIL_KEY,
    "user-email-read",
    STORE_SOURCE,
  );
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed === DEFAULT_USER_EMAIL ||
    isTelegramAccountId(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function persistPrimaryProvider(provider: AuthProvider | null): void {
  if (provider) {
    safeLocalStorageSet(
      PRIMARY_PROVIDER_KEY,
      provider,
      "primary-provider-write",
      STORE_SOURCE,
    );
  } else {
    safeLocalStorageRemove(
      PRIMARY_PROVIDER_KEY,
      "primary-provider-remove",
      STORE_SOURCE,
    );
  }
}

function persistActiveAccount(accountId: string | null): void {
  if (accountId) {
    safeLocalStorageSet(
      ACTIVE_ACCOUNT_KEY,
      accountId,
      "active-account-write",
      STORE_SOURCE,
    );
  } else {
    safeLocalStorageRemove(
      ACTIVE_ACCOUNT_KEY,
      "active-account-remove",
      STORE_SOURCE,
    );
  }
}

function resolvePrimary(
  preferred: AuthProvider | null,
  googleConnected: boolean,
  telegramConnected: boolean,
): AuthProvider | null {
  if (preferred === "google" && googleConnected) return "google";
  if (preferred === "telegram" && telegramConnected) return "telegram";
  if (googleConnected) return "google";
  if (telegramConnected) return "telegram";
  return null;
}

function isValidConnectedAccount(
  accountId: string | null,
  googleConnected: boolean,
  googleId: string | null,
  telegramConnected: boolean,
  telegramId: string | null,
): boolean {
  if (!accountId) return false;
  if (isTelegramAccountId(accountId)) {
    return telegramConnected && telegramId !== null && accountId === telegramId;
  }
  if (!googleConnected || !isGoogleAccountId(accountId)) return false;
  return googleId === null || accountId === googleId;
}

function deriveUserProfile(
  primary: AuthProvider | null,
  googleProfile: UserProfile | null,
  telegramProfile: TelegramProfile | null,
): UserProfile | null {
  if (primary === "telegram") {
    return telegramProfile
      ? telegramProfileToUserProfile(telegramProfile)
      : null;
  }
  if (primary === "google") return googleProfile;
  return null;
}

function telegramIdOf(profile: TelegramProfile | null): string | null {
  return profile ? telegramAccountId(profile.id) : null;
}

interface HydrateAuthSourcesInput {
  hasGoogleToken: boolean;
  googleEmail: string | null;
  telegramStatus: TelegramStatus;
}

interface AuthState {
  /** Whether a session is currently active (at least one connected source). */
  isLoggedIn: boolean;
  /**
   * False until useAuth's hydrate effect has settled both Google and Telegram
   * sources. Until then, isLoggedIn=false only means "not hydrated yet", so
   * gates must not paint logged-out UI from it.
   */
  isAuthHydrated: boolean;
  /** The current Google access token (null when Google is disconnected). */
  accessToken: string | null;
  /** Primary source's derived display profile (Google or Telegram). */
  userProfile: UserProfile | null;
  /** Google source connection state. */
  googleConnected: boolean;
  /** Fetched Google profile, retained even when Telegram is primary. */
  googleProfile: UserProfile | null;
  /** Whether the Telegram feature is available in this build/runtime. */
  telegramAvailable: boolean;
  /** Telegram source connection state. */
  telegramConnected: boolean;
  /** Telegram profile, retained even when Google is primary. */
  telegramProfile: TelegramProfile | null;
  /** First-connected source that owns display name/avatar. */
  primaryProvider: AuthProvider | null;
  /** Account id whose library/root data is active (Google email or telegram:<id>). */
  activeAccountId: string | null;
  /**
   * Mark the session active/inactive. Login and logout flows call this
   * alongside the token writes so UI reacts in the same render.
   * @param isLoggedIn True when a session starts, false on logout.
   */
  setIsLoggedIn: (isLoggedIn: boolean) => void;
  /** Mark the auth hydrate effect as settled (idempotent). */
  setIsAuthHydrated: (isAuthHydrated: boolean) => void;
  /** Swap in a new access token (login, refresh, or logout → null). */
  setAccessToken: (token: string | null) => void;
  /** Store (or clear, on logout) the primary display profile. */
  setUserProfile: (profile: UserProfile | null) => void;
  /** Store the fetched Google profile; only updates userProfile when Google is primary. */
  setGoogleProfile: (profile: UserProfile | null) => void;
  /** Restore persisted session state after Google token + Telegram status are known. */
  hydrateAuthSources: (input: HydrateAuthSourcesInput) => void;
  /** Google sign-in succeeded: connect source, set primary if first, default active. */
  connectGoogle: () => void;
  /** Telegram sign-in succeeded: connect source, set primary if first, default active. */
  connectTelegramSuccess: (profile: TelegramProfile) => void;
  /** Apply a Telegram status result (hydrate/refresh); connected=false clears Telegram. */
  applyTelegramStatus: (status: TelegramStatus) => void;
  /** Remove only the Google source and recompute primary/active/profile. */
  clearGoogleSource: () => void;
  /** Remove only the Telegram source and recompute primary/active/profile. */
  clearTelegramSource: () => void;
  /** Switch active account among connected sources; persists ACTIVE_ACCOUNT_KEY. */
  switchActiveAccount: (accountId: string) => boolean;
  /** Full logout: clear every source, profile, persisted primary/active keys. */
  resetAuthSession: () => void;
}

/**
 * Global auth state: session flags, both connected sources (Google + Telegram),
 * primary display provider, active library account, and their profiles. Kept
 * separate from the token lifecycle in apiClient/useAuth so any component can
 * render login-dependent UI from one source of truth.
 */
export const useAuthStore = create<AuthState>((set, get) => ({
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
  setIsLoggedIn: (isLoggedIn) => {
    set({ isLoggedIn });
  },
  setIsAuthHydrated: (isAuthHydrated) => {
    set({ isAuthHydrated });
  },
  setAccessToken: (accessToken) => {
    set({ accessToken });
  },
  setUserProfile: (userProfile) => {
    set({ userProfile });
  },
  setGoogleProfile: (profile) => {
    set((state) => {
      let activeAccountId = state.activeAccountId;
      if (!activeAccountId && profile?.email && state.googleConnected) {
        activeAccountId = profile.email;
        persistActiveAccount(activeAccountId);
      }
      return {
        googleProfile: profile,
        activeAccountId,
        userProfile:
          state.primaryProvider === "google" ? profile : state.userProfile,
      };
    });
  },
  hydrateAuthSources: ({ hasGoogleToken, googleEmail, telegramStatus }) => {
    const storedPrimary = readStoredPrimary();
    const storedActive = readStoredActive();
    const googleConnected = hasGoogleToken;
    const normalizedGoogleEmail =
      googleEmail &&
      googleEmail.trim().length > 0 &&
      googleEmail.trim() !== DEFAULT_USER_EMAIL &&
      !isTelegramAccountId(googleEmail.trim())
        ? googleEmail.trim()
        : null;
    const telegramConnected =
      telegramStatus.connected && telegramStatus.profile !== null;
    const telegramProfile = telegramConnected ? telegramStatus.profile : null;
    const primaryProvider = resolvePrimary(
      storedPrimary,
      googleConnected,
      telegramConnected,
    );
    const googleId = googleConnected ? normalizedGoogleEmail : null;
    const telegramId = telegramConnected ? telegramIdOf(telegramProfile) : null;
    const activeAccountId = isValidConnectedAccount(
      storedActive,
      googleConnected,
      googleId,
      telegramConnected,
      telegramId,
    )
      ? storedActive
      : primaryProvider === "telegram"
        ? telegramId
        : primaryProvider === "google"
          ? googleId
          : null;
    persistPrimaryProvider(primaryProvider);
    persistActiveAccount(activeAccountId);
    set({
      isLoggedIn: googleConnected || telegramConnected,
      googleConnected,
      googleProfile: null,
      telegramAvailable: telegramStatus.available,
      telegramConnected,
      telegramProfile,
      primaryProvider,
      activeAccountId,
      userProfile: deriveUserProfile(primaryProvider, null, telegramProfile),
    });
  },
  connectGoogle: () => {
    set((state) => {
      const primaryProvider = state.primaryProvider ?? "google";
      const googleId = state.googleProfile?.email ?? readStoredGoogleEmail();
      const telegramId = state.telegramConnected
        ? telegramIdOf(state.telegramProfile)
        : null;
      let activeAccountId = state.activeAccountId;
      if (!activeAccountId) {
        activeAccountId =
          primaryProvider === "telegram" ? telegramId : googleId;
      }
      persistPrimaryProvider(primaryProvider);
      persistActiveAccount(activeAccountId);
      return {
        googleConnected: true,
        isLoggedIn: true,
        primaryProvider,
        activeAccountId,
        userProfile: deriveUserProfile(
          primaryProvider,
          state.googleProfile,
          state.telegramProfile,
        ),
      };
    });
  },
  connectTelegramSuccess: (profile) => {
    set((state) => {
      const primaryProvider = state.primaryProvider ?? "telegram";
      const telegramId = telegramAccountId(profile.id);
      let activeAccountId = state.activeAccountId;
      if (!activeAccountId) {
        activeAccountId =
          primaryProvider === "telegram"
            ? telegramId
            : (state.googleProfile?.email ?? readStoredGoogleEmail());
      }
      persistPrimaryProvider(primaryProvider);
      persistActiveAccount(activeAccountId);
      return {
        telegramAvailable: true,
        telegramConnected: true,
        telegramProfile: profile,
        isLoggedIn: true,
        primaryProvider,
        activeAccountId,
        userProfile: deriveUserProfile(
          primaryProvider,
          state.googleProfile,
          profile,
        ),
      };
    });
  },
  applyTelegramStatus: (status) => {
    if (status.connected && status.profile) {
      set((state) => {
        const profile = status.profile;
        if (!profile) return {};
        const primaryProvider = state.primaryProvider ?? "telegram";
        const telegramId = telegramAccountId(profile.id);
        let activeAccountId = state.activeAccountId;
        if (!activeAccountId) {
          activeAccountId =
            primaryProvider === "telegram"
              ? telegramId
              : (state.googleProfile?.email ?? readStoredGoogleEmail());
        }
        persistPrimaryProvider(primaryProvider);
        persistActiveAccount(activeAccountId);
        return {
          telegramAvailable: true,
          telegramConnected: true,
          telegramProfile: profile,
          isLoggedIn: true,
          primaryProvider,
          activeAccountId,
          userProfile: deriveUserProfile(
            primaryProvider,
            state.googleProfile,
            profile,
          ),
        };
      });
      return;
    }
    set((state) => {
      const googleConnected = state.googleConnected;
      let primaryProvider = state.primaryProvider;
      if (primaryProvider === "telegram") {
        primaryProvider = googleConnected ? "google" : null;
      }
      if (primaryProvider === "google" && !googleConnected) {
        primaryProvider = null;
      }
      const googleId = state.googleProfile?.email ?? readStoredGoogleEmail();
      const shouldReplaceActive =
        state.activeAccountId === null ||
        isTelegramAccountId(state.activeAccountId) ||
        !googleConnected;
      const activeAccountId = shouldReplaceActive
        ? primaryProvider === "google"
          ? googleId
          : null
        : state.activeAccountId;
      persistPrimaryProvider(primaryProvider);
      persistActiveAccount(activeAccountId);
      return {
        telegramAvailable: status.available,
        telegramConnected: false,
        telegramProfile: null,
        isLoggedIn: googleConnected,
        primaryProvider,
        activeAccountId,
        userProfile: deriveUserProfile(
          primaryProvider,
          state.googleProfile,
          null,
        ),
      };
    });
  },
  clearGoogleSource: () => {
    set((state) => {
      const telegramConnected = state.telegramConnected;
      const remainingTelegramId = telegramConnected
        ? telegramIdOf(state.telegramProfile)
        : null;
      let primaryProvider = state.primaryProvider;
      if (primaryProvider === "google") {
        primaryProvider = telegramConnected ? "telegram" : null;
      } else if (primaryProvider === "telegram" && !telegramConnected) {
        primaryProvider = null;
      }
      if (!primaryProvider && telegramConnected) {
        primaryProvider = "telegram";
      }
      const activeAccountId = remainingTelegramId;
      persistPrimaryProvider(primaryProvider);
      persistActiveAccount(activeAccountId);
      return {
        accessToken: null,
        googleConnected: false,
        googleProfile: null,
        isLoggedIn: telegramConnected,
        primaryProvider,
        activeAccountId,
        userProfile: deriveUserProfile(
          primaryProvider,
          null,
          state.telegramProfile,
        ),
      };
    });
  },
  clearTelegramSource: () => {
    set((state) => {
      const googleConnected = state.googleConnected;
      const googleId = googleConnected
        ? (state.googleProfile?.email ?? readStoredGoogleEmail())
        : null;
      let primaryProvider = state.primaryProvider;
      if (primaryProvider === "telegram") {
        primaryProvider = googleConnected ? "google" : null;
      }
      if (primaryProvider === "google" && !googleConnected) {
        primaryProvider = null;
      }
      if (!primaryProvider && googleConnected) {
        primaryProvider = "google";
      }
      let activeAccountId = state.activeAccountId;
      if (isTelegramAccountId(activeAccountId) || activeAccountId === null) {
        activeAccountId = googleConnected ? googleId : null;
      } else if (!googleConnected) {
        activeAccountId = null;
      }
      persistPrimaryProvider(primaryProvider);
      persistActiveAccount(activeAccountId);
      return {
        telegramConnected: false,
        telegramProfile: null,
        isLoggedIn: googleConnected,
        primaryProvider,
        activeAccountId,
        userProfile: deriveUserProfile(
          primaryProvider,
          state.googleProfile,
          null,
        ),
      };
    });
  },
  switchActiveAccount: (accountId) => {
    const state = get();
    if (!accountId) return false;
    const telegramValid =
      state.telegramConnected &&
      state.telegramProfile !== null &&
      accountId === telegramAccountId(state.telegramProfile.id);
    const googleKnownEmail =
      state.googleProfile?.email ?? readStoredGoogleEmail();
    const googleValid =
      state.googleConnected &&
      googleKnownEmail !== null &&
      isGoogleAccountId(accountId) &&
      accountId === googleKnownEmail;
    if (!telegramValid && !googleValid) return false;
    persistActiveAccount(accountId);
    set({ activeAccountId: accountId });
    return true;
  },
  resetAuthSession: () => {
    persistPrimaryProvider(null);
    persistActiveAccount(null);
    set({
      isLoggedIn: false,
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
  },
}));
