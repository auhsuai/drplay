// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCESS_TOKEN_KEY,
  DEFAULT_USER_EMAIL,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  SORT_OPTION_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  DB_NAV_STATE_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountSortOptionKey,
  accountDbNavStateKey,
  scopedAccountKey,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

afterEach(() => {
  vi.restoreAllMocks();
});

// Guard test: these key values are shared across useAuth, apiClient,
// useServiceWorker and useAppGlobalEvents. Renaming any of them in one place
// without the others would silently split the token session, so the exact
// string values are pinned here to fail loudly on accidental drift.
describe("storageKeys token keys", () => {
  it("pins the exact localStorage key values used by the auth modules", () => {
    expect(ACCESS_TOKEN_KEY).toBe("drplay_access_token");
    expect(REFRESH_TOKEN_KEY).toBe("drplay_refresh_token");
    expect(TOKEN_TIME_KEY).toBe("drplay_token_time");
  });
});

describe("account-scoped key helpers", () => {
  it("scopes keys with ::<accountId> and keeps the legacy key for the default sentinel", () => {
    expect(scopedAccountKey(ROOT_FOLDER_KEY, "a@example.com")).toBe(
      "drplay_root_folder::a@example.com",
    );
    expect(accountRootFolderKey("telegram:42")).toBe(
      "drplay_root_folder::telegram:42",
    );
    expect(accountRootFoldersKey("a@example.com")).toBe(
      `${ROOT_FOLDERS_KEY}::a@example.com`,
    );
    expect(accountSortOptionKey("a@example.com")).toBe(
      `${SORT_OPTION_KEY}::a@example.com`,
    );
    expect(accountDbNavStateKey("a@example.com")).toBe(
      `${DB_NAV_STATE_KEY}::a@example.com`,
    );
    expect(accountRootFolderKey(DEFAULT_USER_EMAIL)).toBe(ROOT_FOLDER_KEY);
    expect(accountSortOptionKey(DEFAULT_USER_EMAIL)).toBe(SORT_OPTION_KEY);
  });
});

describe("safeLocalStorageGet", () => {
  it("returns the stored value on success", () => {
    localStorage.setItem(SORT_OPTION_KEY, "artist");
    expect(safeLocalStorageGet(SORT_OPTION_KEY, "sort-option-read")).toBe(
      "artist",
    );
  });

  it("returns null and logs a warn `label-failed:<name>` when getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    const result = safeLocalStorageGet(SORT_OPTION_KEY, "sort-option-read");
    expect(result).toBeNull();
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "useDrive",
      message: "sort-option-read-failed:SecurityError",
    });
  });
});

describe("safeLocalStorageSet", () => {
  it("writes the value on success", () => {
    safeLocalStorageSet(ROOT_FOLDER_KEY, "root-B", "root-folder-write");
    expect(localStorage.getItem(ROOT_FOLDER_KEY)).toBe("root-B");
  });

  it("does not throw and logs a warn `label-failed:<name>` when setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });

    expect(() => {
      safeLocalStorageSet(ROOT_FOLDER_KEY, "x", "root-folder-write");
    }).not.toThrow();
    expect(mockedCaptureError).toHaveBeenCalledWith({
      level: "warn",
      source: "useDrive",
      message: "root-folder-write-failed:QuotaExceededError",
    });
  });
});
