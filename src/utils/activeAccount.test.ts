// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAuthStore } from "../store/authStore";
import { getActiveAccountId } from "./activeAccount";
import {
  ACTIVE_ACCOUNT_KEY,
  DEFAULT_USER_EMAIL,
  USER_EMAIL_KEY,
} from "./storageKeys";

describe("getActiveAccountId", () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ activeAccountId: null });
  });

  afterEach(() => {
    localStorage.clear();
    useAuthStore.setState({ activeAccountId: null });
  });

  it("prefers the auth store's activeAccountId", () => {
    localStorage.setItem(USER_EMAIL_KEY, "google@example.com");
    useAuthStore.setState({ activeAccountId: "telegram:42" });
    expect(getActiveAccountId()).toBe("telegram:42");
  });

  it("falls back to the stored Google email when the store has no active account", () => {
    localStorage.setItem(USER_EMAIL_KEY, "google@example.com");
    expect(getActiveAccountId()).toBe("google@example.com");
  });

  it("uses the persisted active account id before auth hydration, over the Google email fallback", () => {
    localStorage.setItem(USER_EMAIL_KEY, "google@example.com");
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    expect(getActiveAccountId()).toBe("telegram:42");
  });

  it("prefers the auth store's active account over the persisted active key", () => {
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, "telegram:42");
    useAuthStore.setState({ activeAccountId: "google@example.com" });
    expect(getActiveAccountId()).toBe("google@example.com");
  });

  it("falls back to the default sentinel for a missing, sentinel or telegram email value", () => {
    expect(getActiveAccountId()).toBe(DEFAULT_USER_EMAIL);
    localStorage.setItem(USER_EMAIL_KEY, DEFAULT_USER_EMAIL);
    expect(getActiveAccountId()).toBe(DEFAULT_USER_EMAIL);
    localStorage.setItem(USER_EMAIL_KEY, "telegram:42");
    expect(getActiveAccountId()).toBe(DEFAULT_USER_EMAIL);
  });
});
