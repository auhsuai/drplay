// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { countOtherAccountsRootFolders } from "./rootFolderQuota";
import {
  DEFAULT_USER_EMAIL,
  ROOT_FOLDERS_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
} from "./storageKeys";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({
  captureError: vi.fn(),
}));

const mockedCaptureError = vi.mocked(captureError);

const roots = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${String(i + 1)}`,
    name: `Root ${prefix}${String(i + 1)}`,
  }));

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("countOtherAccountsRootFolders", () => {
  it("sums stored lists across accounts and excludes the active account's own list", () => {
    localStorage.setItem(
      accountRootFoldersKey("a@example.com"),
      JSON.stringify(roots("g", 12)),
    );
    localStorage.setItem(
      accountRootFoldersKey("telegram:42"),
      JSON.stringify(roots("t", 8)),
    );

    expect(countOtherAccountsRootFolders("a@example.com")).toBe(8);
    expect(countOtherAccountsRootFolders("telegram:42")).toBe(12);
  });

  it("excludes the bare legacy key for the active Google account but counts it for Telegram", () => {
    localStorage.setItem(ROOT_FOLDERS_KEY, JSON.stringify(roots("d", 3)));
    localStorage.setItem(
      accountRootFoldersKey("telegram:42"),
      JSON.stringify(roots("t", 8)),
    );

    expect(countOtherAccountsRootFolders(DEFAULT_USER_EMAIL)).toBe(8);
    expect(countOtherAccountsRootFolders("a@example.com")).toBe(8);
    expect(countOtherAccountsRootFolders("telegram:42")).toBe(3);
  });

  it("ignores scalar root keys, unrelated keys and empty storage", () => {
    localStorage.setItem(accountRootFolderKey("telegram:42"), "root-T");
    localStorage.setItem("drplay_unrelated", JSON.stringify(roots("x", 20)));

    expect(countOtherAccountsRootFolders("a@example.com")).toBe(0);
  });

  it("counts raw array entries of an invalid list and ignores corrupt JSON with a warn", () => {
    localStorage.setItem(
      accountRootFoldersKey("telegram:42"),
      JSON.stringify([
        { id: "ok", name: "Ok" },
        { id: 42, name: "Bad" },
      ]),
    );
    localStorage.setItem(accountRootFoldersKey("b@example.com"), "{not-json");

    expect(countOtherAccountsRootFolders("a@example.com")).toBe(2);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "root-folders-quota-parse",
        ) as unknown as string,
      }),
    );
  });
});
