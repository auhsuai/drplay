import { useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useShallow } from "zustand/react/shallow";
import { useAuthStore } from "../store/authStore";
import {
  scheduleProactiveRefresh,
  TOKEN_EXPIRY_MS,
  writeRefreshToken,
} from "../utils/apiClient";
import {
  ACCESS_TOKEN_KEY,
  DEFAULT_USER_EMAIL,
  TOKEN_TIME_KEY,
  USER_EMAIL_KEY,
} from "../utils/storageKeys";
import {
  getTelegramStatus,
  isTauriRuntime,
  logoutTelegram,
  refreshTelegramProfile,
  type TelegramProfile,
  type TelegramStatus,
} from "../utils/telegram";
import { telegramAccountId } from "../utils/accountIds";
import { wipeTelegramAccountData } from "../utils/telegramIndex";
import { stopTelegramTopicScans } from "../utils/telegramTopicScanQueue";
import { logAuth } from "./auth/authLog";
import {
  runGooglePartialCleanup,
  runLogoutCleanup,
} from "./auth/logoutCleanup";
import { useAuthEventListeners } from "./auth/useAuthEventListeners";
import { useAuthBackgroundSync } from "./auth/useAuthBackgroundSync";
import { useAuthProfileSync } from "./auth/useAuthProfileSync";
import { classifyError } from "./useDriveShared";

interface TokenData {
  access_token: string;
  refresh_token?: string | undefined;
  expires_in?: number | undefined;
}

const TELEGRAM_UNAVAILABLE_STATUS: TelegramStatus = {
  available: false,
  connected: false,
  profile: null,
};

function clearTelegramLocalIndex(profile: TelegramProfile | null): void {
  stopTelegramTopicScans();
  if (profile === null) return;
  const accountId = telegramAccountId(profile.id);
  void wipeTelegramAccountData(accountId).catch((err: unknown) => {
    void logAuth(
      "warn",
      `Telegram local index wipe failed: ${classifyError(err)}`,
    );
  });
}

function readStoredGoogleEmail(): string {
  try {
    const raw = localStorage.getItem(USER_EMAIL_KEY);
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length > 0 && trimmed !== DEFAULT_USER_EMAIL) return trimmed;
  } catch {
    void logAuth("warn", "auth-storage-read-failed");
  }
  return "";
}

/**
 * Auth lifecycle hook: hydrates both sources from localStorage (Google) and
 * the Rust backend (Telegram) on mount, starts/stops the pro-sync worker and
 * proactive token refresh while Google is connected, fetches the Google
 * profile, maintains the two-source session model (primary provider + active
 * account), and owns full logout plus per-source disconnects.
 */
export const useAuth = (onLogoutExt?: () => void) => {
  const {
    isLoggedIn,
    isAuthHydrated,
    accessToken,
    userProfile,
    googleConnected,
    googleProfile,
    telegramAvailable,
    telegramConnected,
    telegramProfile,
    primaryProvider,
    activeAccountId,
    setIsLoggedIn,
    setIsAuthHydrated,
    setAccessToken,
    setUserProfile,
    hydrateAuthSources,
    connectGoogle,
    connectTelegramSuccess: connectTelegramSuccessAction,
    applyTelegramStatus,
    clearGoogleSource,
    clearTelegramSource,
    resetAuthSession,
    switchActiveAccount,
  } = useAuthStore(
    useShallow((state) => ({
      isLoggedIn: state.isLoggedIn,
      isAuthHydrated: state.isAuthHydrated,
      accessToken: state.accessToken,
      userProfile: state.userProfile,
      googleConnected: state.googleConnected,
      googleProfile: state.googleProfile,
      telegramAvailable: state.telegramAvailable,
      telegramConnected: state.telegramConnected,
      telegramProfile: state.telegramProfile,
      primaryProvider: state.primaryProvider,
      activeAccountId: state.activeAccountId,
      setIsLoggedIn: state.setIsLoggedIn,
      setIsAuthHydrated: state.setIsAuthHydrated,
      setAccessToken: state.setAccessToken,
      setUserProfile: state.setUserProfile,
      hydrateAuthSources: state.hydrateAuthSources,
      connectGoogle: state.connectGoogle,
      connectTelegramSuccess: state.connectTelegramSuccess,
      applyTelegramStatus: state.applyTelegramStatus,
      clearGoogleSource: state.clearGoogleSource,
      clearTelegramSource: state.clearTelegramSource,
      resetAuthSession: state.resetAuthSession,
      switchActiveAccount: state.switchActiveAccount,
    })),
  );

  // Guard against concurrent logout: handleLogout can fire from a manual click
  // or the 'auth-logout' event (dispatched by apiClient) at the same time.
  // Without this, onLogoutExt and backend cleanup run multiple times (double
  // navigation / redundant revoke calls).
  const isLoggingOutRef = useRef(false);
  const isLoggingOut = () => isLoggingOutRef.current;
  // Bumped whenever the Telegram session is explicitly changed/ended so a
  // late background profile refresh can never resurrect or overwrite it.
  const telegramEpochRef = useRef(0);
  const onLogoutExtRef = useRef(onLogoutExt);
  useEffect(() => {
    onLogoutExtRef.current = onLogoutExt;
  }, [onLogoutExt]);

  const startTelegramBackgroundRefresh = useCallback(() => {
    const epoch = telegramEpochRef.current;
    void refreshTelegramProfile()
      .then((status) => {
        if (telegramEpochRef.current !== epoch) return;
        applyTelegramStatus(status);
      })
      .catch((err: unknown) => {
        // Network/avatar refresh failure must not drop the connected session.
        void logAuth(
          "warn",
          `Telegram profile refresh failed (best-effort): ${classifyError(err)}`,
        );
      });
  }, [applyTelegramStatus]);

  // Initialize Google token from localStorage and probe Telegram status; wait
  // for both before declaring auth hydrated. Outside Tauri the Telegram probe
  // is known-unavailable synchronously (no invoke is ever made).
  useEffect(() => {
    let cancelled = false;
    let savedToken: string | null = null;
    try {
      savedToken = localStorage.getItem(ACCESS_TOKEN_KEY);
    } catch {
      void logAuth("warn", "auth-storage-read-failed");
    }
    let googleEmail: string | null = null;
    try {
      const raw = localStorage.getItem(USER_EMAIL_KEY);
      if (raw && raw.trim().length > 0 && raw.trim() !== DEFAULT_USER_EMAIL) {
        googleEmail = raw.trim();
      }
    } catch {
      void logAuth("warn", "auth-storage-read-failed");
    }

    const finishHydration = (status: TelegramStatus) => {
      if (cancelled) return;
      hydrateAuthSources({
        hasGoogleToken: Boolean(savedToken),
        googleEmail,
        telegramStatus: status,
      });
      if (savedToken) {
        setAccessToken(savedToken);
        let issueTime: number;
        try {
          issueTime = parseInt(localStorage.getItem(TOKEN_TIME_KEY) || "", 10);
        } catch {
          void logAuth("warn", "auth-storage-read-failed");
          issueTime = NaN;
        }
        // Corrupt/missing token_time -> treat as expired and refresh promptly
        // (scheduleProactiveRefresh clamps the minimum to 5s). The remaining
        // lifetime is measured against TOKEN_EXPIRY_MS (the stale threshold
        // getValidToken enforces), not the server's 3600s expires_in, so the
        // proactive timer always fires before the token is considered stale.
        const remainingSec =
          Number.isFinite(issueTime) && issueTime > 0
            ? (TOKEN_EXPIRY_MS - (Date.now() - issueTime)) / 1000
            : 0;
        scheduleProactiveRefresh(remainingSec > 0 ? remainingSec : 0);
      }
      // P2-04-9: hydrate settled LAST so no earlier step can leave the gate
      // undecided while both sources have now been checked.
      setIsAuthHydrated(true);
      if (status.connected && status.profile) {
        startTelegramBackgroundRefresh();
      }
    };

    if (!isTauriRuntime()) {
      finishHydration(TELEGRAM_UNAVAILABLE_STATUS);
      return () => {
        cancelled = true;
      };
    }

    void getTelegramStatus()
      .then((status) => {
        finishHydration(status);
      })
      .catch((err: unknown) => {
        // getTelegramStatus already swallows errors, kept as a defensive net.
        if (cancelled) return;
        void logAuth(
          "warn",
          `Telegram status probe failed — continuing without Telegram: ${classifyError(err)}`,
        );
        finishHydration(TELEGRAM_UNAVAILABLE_STATUS);
      });

    return () => {
      cancelled = true;
    };
  }, [
    hydrateAuthSources,
    setAccessToken,
    setIsAuthHydrated,
    startTelegramBackgroundRefresh,
  ]);

  const handleLoginSuccess = (tokenData: TokenData | null | undefined) => {
    if (isLoggingOut()) return;
    if (
      !tokenData ||
      typeof tokenData.access_token !== "string" ||
      tokenData.access_token.length === 0
    ) {
      void logAuth(
        "error",
        "Login aborted: malformed token response (missing access_token) — no token leaked",
      );
      return;
    }
    try {
      localStorage.setItem(ACCESS_TOKEN_KEY, tokenData.access_token);
      localStorage.setItem(TOKEN_TIME_KEY, Date.now().toString());
      if (tokenData.refresh_token) {
        // The keyring (via writeRefreshToken) is the source of truth for the
        // long-lived token; never persist it to localStorage directly.
        // writeRefreshToken removes the legacy LS copy on keyring success and
        // keeps it (logged) as a degraded fallback on failure — it never
        // rejects, so this stays fire-and-forget.
        void writeRefreshToken(tokenData.refresh_token);
      }
    } catch {
      void logAuth("warn", "auth-storage-write-failed");
    }
    setAccessToken(tokenData.access_token);
    // Connect Google without overriding an existing primary/active source
    // (Settings connect Google while Telegram is primary).
    connectGoogle();
    setIsLoggedIn(true);

    // Fallback to TOKEN_EXPIRY_MS/1000 (the stale threshold) when the backend
    // omits expires_in — consistent with apiClient's single expiry model.
    scheduleProactiveRefresh(tokenData.expires_in || TOKEN_EXPIRY_MS / 1000);
  };

  const connectGoogleAccount = useCallback(
    async (onError?: (error: unknown) => void): Promise<TokenData | null> => {
      if (isLoggingOutRef.current) return null;
      try {
        const token = await invoke<TokenData | null>("login_google_native");
        if (
          !token ||
          typeof token.access_token !== "string" ||
          token.access_token.length === 0
        ) {
          void logAuth(
            "error",
            "Google connect aborted: malformed token response (missing access_token) — no token leaked",
          );
          onError?.(new Error("malformed token response"));
          return null;
        }
        handleLoginSuccess(token);
        return token;
      } catch (err: unknown) {
        const name = err instanceof Error ? err.name : typeof err;
        const message = err instanceof Error ? err.message : String(err);
        void logAuth(
          "warn",
          `Google connect failed (Settings): ${name}: ${message}`,
        );
        onError?.(err);
        return null;
      }
    },
    // handleLoginSuccess is recreated per render but only closes over stable
    // store setters/actions and refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const connectTelegramSuccess = useCallback(
    (profile: TelegramProfile) => {
      telegramEpochRef.current += 1;
      connectTelegramSuccessAction(profile);
    },
    [connectTelegramSuccessAction],
  );

  const disconnectTelegram = useCallback(async () => {
    if (isLoggingOutRef.current) return;
    telegramEpochRef.current += 1;
    try {
      await logoutTelegram();
    } catch (err: unknown) {
      // Backend logout clears local files even on server error, but an invoke
      // failure must still end the frontend Telegram session.
      void logAuth(
        "warn",
        `Telegram logout failed — clearing local Telegram state anyway: ${classifyError(err)}`,
      );
    }
    clearTelegramLocalIndex(telegramProfile);
    clearTelegramSource();
  }, [clearTelegramSource, telegramProfile]);

  const handleLogout = useCallback(async () => {
    if (isLoggingOutRef.current) return;
    isLoggingOutRef.current = true;
    telegramEpochRef.current += 1;
    const shouldLogoutTelegram = telegramConnected;
    try {
      await runLogoutCleanup({
        clearLoginState: () => {
          setIsLoggedIn(false);
          setAccessToken(null);
          setUserProfile(null);
          resetAuthSession();
        },
        getOnLogoutExt: () => onLogoutExtRef.current,
      });
      if (shouldLogoutTelegram) {
        try {
          await logoutTelegram();
        } catch (err: unknown) {
          void logAuth(
            "warn",
            `Telegram logout failed during full logout: ${classifyError(err)}`,
          );
        }
        clearTelegramLocalIndex(telegramProfile);
      }
    } finally {
      isLoggingOutRef.current = false;
    }
  }, [
    telegramConnected,
    telegramProfile,
    setIsLoggedIn,
    setAccessToken,
    setUserProfile,
    resetAuthSession,
  ]);

  const disconnectGoogle = useCallback(async () => {
    if (!telegramConnected) {
      // No other source remains: same as full logout (all cleanup + logoutExt).
      await handleLogout();
      return;
    }
    if (isLoggingOutRef.current) return;
    isLoggingOutRef.current = true;
    try {
      await runGooglePartialCleanup({
        googleEmail: googleProfile?.email ?? readStoredGoogleEmail(),
        clearGoogleState: () => {
          setAccessToken(null);
          clearGoogleSource();
        },
      });
    } finally {
      isLoggingOutRef.current = false;
    }
  }, [
    telegramConnected,
    handleLogout,
    googleProfile,
    setAccessToken,
    clearGoogleSource,
  ]);

  useAuthEventListeners({
    onLogout: handleLogout,
    isLoggingOut: () => isLoggingOutRef.current,
  });
  useAuthBackgroundSync({ isLoggedIn, accessToken });
  useAuthProfileSync({ isLoggedIn, accessToken });

  return {
    isLoggedIn,
    isAuthHydrated,
    accessToken,
    userProfile,
    googleConnected,
    googleProfile,
    telegramAvailable,
    telegramConnected,
    telegramProfile,
    primaryProvider,
    activeAccountId,
    handleLoginSuccess,
    handleLogout,
    connectGoogleAccount,
    connectTelegramSuccess,
    disconnectGoogle,
    disconnectTelegram,
    switchActiveAccount,
  };
};
