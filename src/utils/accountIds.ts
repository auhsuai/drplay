import type { UserProfile } from "../types";
import type { TelegramProfile } from "./telegram";

export type AuthProvider = "google" | "telegram";

export const TELEGRAM_ACCOUNT_PREFIX = "telegram:";

/** Google accounts use their email (legacy-compatible); Telegram uses `telegram:<profile.id>`. */
export function telegramAccountId(profileId: number): string {
  return `${TELEGRAM_ACCOUNT_PREFIX}${String(profileId)}`;
}

export function isTelegramAccountId(
  accountId: string | null | undefined,
): boolean {
  return (
    typeof accountId === "string" &&
    accountId.startsWith(TELEGRAM_ACCOUNT_PREFIX)
  );
}

export function isGoogleAccountId(
  accountId: string | null | undefined,
): boolean {
  return (
    typeof accountId === "string" &&
    accountId.trim().length > 0 &&
    !isTelegramAccountId(accountId)
  );
}

export function telegramProfileToUserProfile(
  profile: TelegramProfile,
): UserProfile {
  return {
    name: profile.fullName,
    email: profile.username ? `@${profile.username}` : "",
    picture: profile.avatarDataUrl ?? "",
  };
}

/**
 * Display profile for the active library account (Google email or
 * `telegram:<id>`). Falls back to the primary display profile while the active
 * source's profile is not loaded yet (or when there is no active account).
 */
export function deriveActiveUserProfile({
  activeAccountId,
  googleConnected,
  googleProfile,
  telegramConnected,
  telegramProfile,
  fallbackProfile,
}: {
  activeAccountId: string | null;
  googleConnected: boolean;
  googleProfile: UserProfile | null;
  telegramConnected: boolean;
  telegramProfile: TelegramProfile | null;
  fallbackProfile: UserProfile | null;
}): UserProfile | null {
  if (isTelegramAccountId(activeAccountId)) {
    return telegramConnected && telegramProfile
      ? telegramProfileToUserProfile(telegramProfile)
      : fallbackProfile;
  }
  if (googleConnected && googleProfile) return googleProfile;
  return fallbackProfile;
}
