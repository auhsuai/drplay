// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isLegacyGoogleAccount,
  readScopedValue,
  removeScopedValue,
  writeScopedValue,
} from "./accountScopedStorage";
import {
  DEFAULT_USER_EMAIL,
  ROOT_FOLDER_KEY,
  scopedAccountKey,
} from "./storageKeys";

const GOOGLE_A = "a@example.com";
const GOOGLE_B = "b@example.com";
const TELEGRAM = "telegram:42";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("isLegacyGoogleAccount", () => {
  it("accepts real Google emails only", () => {
    expect(isLegacyGoogleAccount(GOOGLE_A)).toBe(true);
    expect(isLegacyGoogleAccount(TELEGRAM)).toBe(false);
    expect(isLegacyGoogleAccount(DEFAULT_USER_EMAIL)).toBe(false);
    expect(isLegacyGoogleAccount("  ")).toBe(false);
  });
});

describe("scoped account storage", () => {
  it("writes and reads under base::accountId for real accounts", () => {
    writeScopedValue(ROOT_FOLDER_KEY, "root-A", GOOGLE_A, "root-folder-write");
    expect(
      localStorage.getItem(scopedAccountKey(ROOT_FOLDER_KEY, GOOGLE_A)),
    ).toBe("root-A");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
    expect(readScopedValue(ROOT_FOLDER_KEY, GOOGLE_A, "root-folder-read")).toBe(
      "root-A",
    );
    expect(
      readScopedValue(ROOT_FOLDER_KEY, GOOGLE_B, "root-folder-read"),
    ).toBeNull();
  });

  it("keeps the legacy bare key for the default sentinel", () => {
    writeScopedValue(
      ROOT_FOLDER_KEY,
      "root-default",
      DEFAULT_USER_EMAIL,
      "root-folder-write",
    );
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-default");
    expect(
      readScopedValue(ROOT_FOLDER_KEY, DEFAULT_USER_EMAIL, "root-folder-read"),
    ).toBe("root-default");
  });

  it("migrates a legacy Google key to the scoped key and removes the legacy copy", () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-legacy");
    expect(readScopedValue(ROOT_FOLDER_KEY, GOOGLE_A, "root-folder-read")).toBe(
      "root-legacy",
    );
    expect(
      localStorage.getItem(scopedAccountKey(ROOT_FOLDER_KEY, GOOGLE_A)),
    ).toBe("root-legacy");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
  });

  it("prefers the scoped key over a leftover legacy key", () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-legacy");
    localStorage.setItem(
      scopedAccountKey(ROOT_FOLDER_KEY, GOOGLE_A),
      "root-scoped",
    );
    expect(readScopedValue(ROOT_FOLDER_KEY, GOOGLE_A, "root-folder-read")).toBe(
      "root-scoped",
    );
  });

  it("does not migrate legacy keys into a Telegram account and leaves them for Google", () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-legacy");
    expect(
      readScopedValue(ROOT_FOLDER_KEY, TELEGRAM, "root-folder-read"),
    ).toBeNull();
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-legacy");

    writeScopedValue(
      ROOT_FOLDER_KEY,
      "telegram-root",
      TELEGRAM,
      "root-folder-write",
    );
    expect(
      localStorage.getItem(scopedAccountKey(ROOT_FOLDER_KEY, TELEGRAM)),
    ).toBe("telegram-root");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-legacy");
  });

  it("removes only the scoped key for Telegram and both scoped + legacy for Google", () => {
    localStorage.setItem(ROOT_FOLDER_KEY, "root-legacy");
    localStorage.setItem(scopedAccountKey(ROOT_FOLDER_KEY, TELEGRAM), "tg");
    removeScopedValue(ROOT_FOLDER_KEY, TELEGRAM, "root-folder-remove");
    expect(
      localStorage.getItem(scopedAccountKey(ROOT_FOLDER_KEY, TELEGRAM)),
    ).toBeNull();
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-legacy");

    localStorage.setItem(scopedAccountKey(ROOT_FOLDER_KEY, GOOGLE_A), "ga");
    removeScopedValue(ROOT_FOLDER_KEY, GOOGLE_A, "root-folder-remove");
    expect(
      localStorage.getItem(scopedAccountKey(ROOT_FOLDER_KEY, GOOGLE_A)),
    ).toBeNull();
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBeNull();
  });

  it("creates no storage entry when no legacy key exists", () => {
    expect(
      readScopedValue(ROOT_FOLDER_KEY, GOOGLE_A, "root-folder-read"),
    ).toBeNull();
    expect(localStorage.length).toBe(0);
  });
});
