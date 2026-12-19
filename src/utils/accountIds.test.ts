import { describe, expect, it } from "vitest";
import {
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
