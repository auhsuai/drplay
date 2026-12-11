// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  USER_EMAIL_KEY,
} from "../../utils/storageKeys";
import { clearStoredCredentials } from "./credentialStorage";

// F11: a throwing `localStorage.getItem` (SecurityError — a state this codebase
// already handles elsewhere, see useAuth.ts hydration) must NOT skip the four
// removeItem calls. Otherwise the access token survives logout in localStorage
// and the next start silently resumes the session.
const CREDENTIAL_KEYS = [
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  USER_EMAIL_KEY,
] as const;

describe("clearStoredCredentials", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("still removes every credential key when the read throws (SecurityError)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem");

    const cleared = clearStoredCredentials();

    expect(cleared.readFailed).toBe(true);
    expect(cleared.token).toBeNull();
    expect(removeItemSpy).toHaveBeenCalledTimes(CREDENTIAL_KEYS.length);
    for (const key of CREDENTIAL_KEYS) {
      expect(removeItemSpy).toHaveBeenCalledWith(key);
    }
  });

  it("returns the access token and removes every credential key on a normal read", () => {
    for (const key of CREDENTIAL_KEYS) {
      localStorage.setItem(key, key === ACCESS_TOKEN_KEY ? "tok" : "x");
    }
    const removeItemSpy = vi.spyOn(Storage.prototype, "removeItem");

    const cleared = clearStoredCredentials();

    expect(cleared).toEqual({ token: "tok", readFailed: false });
    expect(removeItemSpy).toHaveBeenCalledTimes(CREDENTIAL_KEYS.length);
    for (const key of CREDENTIAL_KEYS) {
      expect(removeItemSpy).toHaveBeenCalledWith(key);
      expect(localStorage.getItem(key)).toBeNull();
    }
  });

  it("keeps going after one removeItem throws, and never throws", () => {
    const failingKey = TOKEN_TIME_KEY;
    const attempted: string[] = [];
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(
      (key: string) => {
        attempted.push(key);
        if (key === failingKey)
          throw new DOMException("denied", "SecurityError");
      },
    );

    let cleared: ReturnType<typeof clearStoredCredentials> | undefined;
    expect(() => {
      cleared = clearStoredCredentials();
    }).not.toThrow();

    expect(cleared?.readFailed).toBe(false);
    // The throwing key is attempted and the guard does not abort the others.
    expect(attempted).toEqual([...CREDENTIAL_KEYS]);
  });
});
