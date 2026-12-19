import { useAuthStore } from "../store/authStore";
import { isTelegramAccountId } from "./accountIds";
import { DEFAULT_USER_EMAIL, getCurrentUserEmail } from "./storageKeys";

/**
 * Active library account id: the auth store's activeAccountId (Google email
 * or `telegram:<id>`), falling back to the stored Google email for legacy
 * sessions/tests, then the "default" sentinel.
 */
export function getActiveAccountId(): string {
  const active = useAuthStore.getState().activeAccountId;
  if (active !== null && active.trim().length > 0) return active;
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

/** Reactive variant for hooks: re-renders when activeAccountId changes. */
export function useActiveAccountId(): string {
  const active = useAuthStore((state) => state.activeAccountId);
  if (active !== null && active.trim().length > 0) return active;
  return getActiveAccountId();
}
