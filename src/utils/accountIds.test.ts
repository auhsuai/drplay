import { describe, expect, it } from "vitest";
import {
  deriveActiveUserProfile,
  isGoogleAccountId,
  isTelegramAccountId,
  telegramAccountId,
  telegramProfileToUserProfile,
} from "./accountIds";
import type { TelegramProfile } from "./telegram";

describe("accountIds", () => {
  it("builds and recognizes telegram account ids", () => {
    const id = telegramAccountId(42);
    expect(id).toBe("telegram:42");
    expect(isTelegramAccountId(id)).toBe(true);
    expect(isTelegramAccountId("g@example.com")).toBe(false);
    expect(isTelegramAccountId(null)).toBe(false);
    expect(isTelegramAccountId(undefined)).toBe(false);
  });

  it("recognizes google account ids as non-empty non-telegram strings", () => {
    expect(isGoogleAccountId("g@example.com")).toBe(true);
    expect(isGoogleAccountId("telegram:42")).toBe(false);
    expect(isGoogleAccountId("")).toBe(false);
    expect(isGoogleAccountId("   ")).toBe(false);
    expect(isGoogleAccountId(null)).toBe(false);
  });

  it("derives the display profile from a Telegram profile", () => {
    const profile: TelegramProfile = {
      id: 7,
      firstName: "An",
      lastName: "Nguyen",
      fullName: "An Nguyen",
      username: "an",
      avatarDataUrl: "data:image/jpeg;base64,AA==",
    };
    expect(telegramProfileToUserProfile(profile)).toEqual({
      name: "An Nguyen",
      email: "@an",
      picture: "data:image/jpeg;base64,AA==",
    });
  });

  it("uses empty email and picture when Telegram has no username/avatar", () => {
    const profile: TelegramProfile = {
      id: 7,
      firstName: null,
      lastName: null,
      fullName: "An",
      username: null,
      avatarDataUrl: null,
    };
    expect(telegramProfileToUserProfile(profile)).toEqual({
      name: "An",
      email: "",
      picture: "",
    });
  });
});

describe("deriveActiveUserProfile", () => {
  const googleProfile = {
    name: "An Ng",
    email: "an@example.com",
    picture: "https://example.com/g.jpg",
  };
  const telegramProfile: TelegramProfile = {
    id: 42,
    firstName: "Nguyen Tan",
    lastName: "An",
    fullName: "Nguyen Tan An",
    username: "nguyen_tan_an",
    avatarDataUrl: "data:image/jpeg;base64,TG",
  };
  const base = {
    googleConnected: true,
    googleProfile,
    telegramConnected: true,
    telegramProfile,
    fallbackProfile: googleProfile,
  };

  it("returns the Google profile when the Google account is active", () => {
    expect(
      deriveActiveUserProfile({ ...base, activeAccountId: "an@example.com" }),
    ).toEqual(googleProfile);
  });

  it("derives the Telegram profile when the Telegram account is active", () => {
    expect(
      deriveActiveUserProfile({ ...base, activeAccountId: "telegram:42" }),
    ).toEqual({
      name: "Nguyen Tan An",
      email: "@nguyen_tan_an",
      picture: "data:image/jpeg;base64,TG",
    });
  });

  it("falls back to the primary profile when the active source profile is unavailable", () => {
    expect(
      deriveActiveUserProfile({
        ...base,
        activeAccountId: "telegram:42",
        telegramProfile: null,
      }),
    ).toBe(googleProfile);
    expect(
      deriveActiveUserProfile({
        ...base,
        activeAccountId: "an@example.com",
        googleProfile: null,
      }),
    ).toBe(googleProfile);
    expect(
      deriveActiveUserProfile({
        activeAccountId: null,
        googleConnected: false,
        googleProfile: null,
        telegramConnected: false,
        telegramProfile: null,
        fallbackProfile: null,
      }),
    ).toBeNull();
  });

  it("treats a missing active account id as the Google default when connected", () => {
    expect(deriveActiveUserProfile({ ...base, activeAccountId: null })).toEqual(
      googleProfile,
    );
  });
});
