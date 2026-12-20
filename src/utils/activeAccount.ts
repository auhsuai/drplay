import { useAuthStore } from "../store/authStore";
import { isGoogleAccountId, isTelegramAccountId } from "./accountIds";
import {
  ACTIVE_ACCOUNT_KEY,
  DEFAULT_USER_EMAIL,
  getCurrentUserEmail,
} from "./storageKeys";

function readStoredActiveAccountId(): string | null {
  try {
    const raw = localStorage.getItem(ACTIVE_ACCOUNT_KEY);
    if (raw === null) return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    // Mirrors getCurrentUserEmail: pre-hydration scope reads must stay silent
    // (unavailable localStorage must not add a log entry to callers' paths).
    return null;
  }
}

/**
 * Active library account id: the auth store's activeAccountId (Google email
 * or `telegram:<id>`), then the persisted active account for the pre-hydration
 * window, then the stored Google email for legacy sessions/tests, then the
 * "default" sentinel.
 */
export function getActiveAccountId(): string {
  const active = useAuthStore.getState().activeAccountId;
  if (active !== null && active.trim().length > 0) return active;
  const storedActive = readStoredActiveAccountId();
  if (storedActive !== null) return storedActive;
  const email = getCurrentUserEmail();
  if (
    email !== DEFAULT_USER_EMAIL &&
    email.trim().length > 0 &&
    !isTelegramAccountId(email)
  ) {
    return email;
  }
  return DEFAULT_USER_EMAIL;
}

/** Active account id only when a real account owns the library, else null. */
export function getRealActiveAccountId(): string | null {
  const accountId = getActiveAccountId();
  return accountId.length > 0 && accountId !== DEFAULT_USER_EMAIL
    ? accountId
    : null;
}

/**
 * Google email scope for backend command sessions (e.g. Telegram copy
 * sessions), even when the active library account is a Telegram account.
 * Falls back to the existing active account sentinel when no Google email is
 * known yet.
 */
export function getActiveGoogleAccountId(): string {
  // Google session scope helper (Telegram copy sessions etc.).
  const state = useAuthStore.getState();
  const profileEmail = state.googleProfile?.email.trim() ?? "";
  if (
    profileEmail !== "" &&
    profileEmail !== DEFAULT_USER_EMAIL &&
    isGoogleAccountId(profileEmail)
  ) {
    return profileEmail;
  }
  const stored = getCurrentUserEmail().trim();
  if (
    stored !== "" &&
    stored !== DEFAULT_USER_EMAIL &&
    isGoogleAccountId(stored)
  ) {
    return stored;
  }
  return getActiveAccountId();
}

/** Reactive variant for hooks: re-renders when activeAccountId changes. */
export function useActiveAccountId(): string {
  const active = useAuthStore((state) => state.activeAccountId);
  if (active !== null && active.trim().length > 0) return active;
  return getActiveAccountId();
}
