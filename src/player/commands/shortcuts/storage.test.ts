// @vitest-environment jsdom
/**
 * Storage is the only layer allowed to touch localStorage, so the tests run in
 * jsdom — the repo's established approach for `safeLocalStorage*` (see
 * `src/utils/storageKeys.test.ts`). jsdom provides a real Storage to spy on, so
 * no hand-rolled stub is needed and the failure paths are exercised against the
 * same object the app uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// captureError is mocked so the corrupt paths can assert the exact log contract
// (count-only, never the payload) without writing to IndexedDB.
interface CapturedError {
  level?: string;
  source: string;
  message: string;
}

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: CapturedError) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../../../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

import { USER_EMAIL_KEY } from "../../../utils/storageKeys";
import { useAuthStore } from "../../../store/authStore";
import { PLAYER_COMMAND_IDS } from "../ids";
import type { KeyBinding } from "./binding";
import { MAX_BINDING_SLOTS } from "./override";
import {
  OVERRIDES_PAYLOAD_VERSION,
  SHORTCUT_OVERRIDES_KEY,
  readShortcutOverrides,
  writeShortcutOverrides,
  type ShortcutOverridesPayload,
} from "./storage";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";

const MUTE = PLAYER_COMMAND_IDS.PLAYER_MUTE;
const QUEUE = PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE;

const F9: KeyBinding = { key: "F9" };

/** The raw text a previous build would have written. */
function writeRaw(key: string, payload: unknown): void {
  localStorage.setItem(key, JSON.stringify(payload));
}

function currentPayload(overrides: ShortcutOverridesPayload["overrides"]) {
  return { v: OVERRIDES_PAYLOAD_VERSION, overrides };
}

/**
 * A payload whose entries are deliberately the WRONG shape. Typed as
 * `Record<string, unknown>` because the point of these cases is data the type
 * system would never let the app produce — a hand-edited or older payload.
 */
function corruptPayload(overrides: Record<string, unknown>) {
  return { v: OVERRIDES_PAYLOAD_VERSION, overrides };
}

/** The most recent log call, typed — avoids `expect.objectContaining`'s `any`. */
function lastLogged(): CapturedError | undefined {
  const calls = captureErrorMock.mock.calls;
  return calls[calls.length - 1]?.[0];
}

function loggedMessages(): string[] {
  return captureErrorMock.mock.calls.map((call) => call[0].message);
}

function setUser(email: string | null): void {
  if (email === null) localStorage.removeItem(USER_EMAIL_KEY);
  else localStorage.setItem(USER_EMAIL_KEY, email);
}

beforeEach(() => {
  captureErrorMock.mockClear();
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
  setUser(ALICE);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("round-trip", () => {
  it("returns what was written", () => {
    const overrides = { [MUTE]: [F9] };
    expect(writeShortcutOverrides(overrides)).toBe(true);
    expect(readShortcutOverrides()).toEqual(overrides);
  });

  it("preserves an explicit empty list through JSON", () => {
    // Decision #9 at the persistence boundary: `[]` must come back as `[]`, not
    // as an absent key, or the removed chord would resurrect on next launch.
    const overrides = { [MUTE]: [] };
    expect(writeShortcutOverrides(overrides)).toBe(true);
    const read = readShortcutOverrides();
    expect(read).toEqual(overrides);
    expect(Object.prototype.hasOwnProperty.call(read, MUTE)).toBe(true);
  });

  it("writes the versioned envelope", () => {
    writeShortcutOverrides({ [QUEUE]: [{ key: "F8" }] });
    expect(
      JSON.parse(
        localStorage.getItem(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`) ?? "null",
      ),
    ).toEqual(currentPayload({ [QUEUE]: [{ key: "F8" }] }));
  });
});

describe("account scoping (decision #1)", () => {
  it("does not leak one account's chords into another", () => {
    writeShortcutOverrides({ [MUTE]: [F9] });
    expect(
      localStorage.getItem(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`),
    ).not.toBeNull();

    setUser(BOB);
    expect(readShortcutOverrides()).toEqual({});

    setUser(ALICE);
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
  });

  it("uses the bare base key while no real account is signed in", () => {
    setUser(null);
    writeShortcutOverrides({ [MUTE]: [F9] });
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).not.toBeNull();
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
  });

  it("scopes by activeAccountId for Telegram and never reads legacy base", () => {
    writeRaw(SHORTCUT_OVERRIDES_KEY, currentPayload({ [MUTE]: [F9] }));
    useAuthStore.setState({ activeAccountId: "telegram:42" });

    expect(readShortcutOverrides()).toEqual({});
    writeShortcutOverrides({ [MUTE]: [{ key: "F10" }] });
    expect(
      localStorage.getItem(`${SHORTCUT_OVERRIDES_KEY}::telegram:42`),
    ).not.toBeNull();
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [{ key: "F10" }] });

    useAuthStore.setState({ activeAccountId: null });
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
  });

  it("treats the default sentinel as no account", () => {
    setUser("default");
    writeShortcutOverrides({ [MUTE]: [F9] });
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).not.toBeNull();
  });
});

describe("legacy fallback (decision #1, upgrade path)", () => {
  it("serves the unscoped payload to a signed-in account that has none", () => {
    writeRaw(SHORTCUT_OVERRIDES_KEY, currentPayload({ [MUTE]: [F9] }));
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
    // The legacy key stays untouched until the next write moves the data.
    expect(localStorage.getItem(SHORTCUT_OVERRIDES_KEY)).not.toBeNull();
  });

  it("prefers the scoped key over the legacy one", () => {
    writeRaw(SHORTCUT_OVERRIDES_KEY, currentPayload({ [MUTE]: [F9] }));
    writeShortcutOverrides({ [MUTE]: [{ key: "F10" }] });
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [{ key: "F10" }] });
  });
});

describe("corrupt payloads — one warn each, never the stored text", () => {
  it("invalid JSON returns {} and logs the parse failure name only", () => {
    localStorage.setItem(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`, "{not json");
    expect(readShortcutOverrides()).toEqual({});
    expect(lastLogged()).toEqual({
      level: "warn",
      source: "shortcuts/storage",
      message: "shortcut-overrides-corrupt: SyntaxError",
    });
  });

  it("an unsupported version returns {} and names the version", () => {
    writeRaw(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`, {
      v: 99,
      overrides: { [MUTE]: [] },
    });
    expect(readShortcutOverrides()).toEqual({});
    expect(lastLogged()?.message).toBe(
      "shortcut-overrides-corrupt: unsupported-version 99",
    );
  });

  it("a non-object payload returns {}", () => {
    writeRaw(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`, ["not", "an", "object"]);
    expect(readShortcutOverrides()).toEqual({});
    expect(lastLogged()?.message).toBe(
      "shortcut-overrides-corrupt: payload-not-object",
    );
  });

  it("a non-object overrides field returns {}", () => {
    writeRaw(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`, {
      v: OVERRIDES_PAYLOAD_VERSION,
      overrides: "nope",
    });
    expect(readShortcutOverrides()).toEqual({});
    expect(lastLogged()?.message).toBe(
      "shortcut-overrides-corrupt: overrides-not-object",
    );
  });

  it("drops an unknown command id and keeps the rest", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      currentPayload({ [MUTE]: [F9], PLAYER_NOT_A_COMMAND: [{ key: "F8" }] }),
    );
    const read = readShortcutOverrides();
    expect(read).toEqual({ [MUTE]: [F9] });
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 1"]);
  });

  it("drops a non-array value", () => {
    writeRaw(`${SHORTCUT_OVERRIDES_KEY}::${ALICE}`, {
      v: OVERRIDES_PAYLOAD_VERSION,
      overrides: { [MUTE]: "F9", [QUEUE]: [{ key: "F8" }] },
    });
    expect(readShortcutOverrides()).toEqual({ [QUEUE]: [{ key: "F8" }] });
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 1"]);
  });

  it("drops a reserved binding but keeps the command's other slots", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      currentPayload({ [MUTE]: [{ key: "Escape" }, F9] }),
    );
    // The KEY survives with the legal slot: dropping it would revive the
    // default "M" chord underneath the user's own choice.
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 1"]);
  });

  it("drops an entry whose chords were ALL invalid, so the defaults come back", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      corruptPayload({ [MUTE]: [{ key: "Escape" }] }),
    );
    // A list that had entries but kept none is corrupt data, not a deliberate
    // "no chord" — that state is stored as a literally empty array. Reporting
    // `{}` restores the default chord instead of silently removing it.
    expect(readShortcutOverrides()).toEqual({});
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 1"]);
  });

  it("keeps a genuinely empty list as a deliberate no-chord state", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      corruptPayload({ [MUTE]: [] }),
    );
    const read = readShortcutOverrides();
    expect(read).toEqual({ [MUTE]: [] });
    expect(Object.prototype.hasOwnProperty.call(read, MUTE)).toBe(true);
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("drops a malformed binding object", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      corruptPayload({ [MUTE]: [{ key: 42 }, null, F9] }),
    );
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 2"]);
  });

  it("truncates a list longer than the slot cap", () => {
    const five = [
      F9,
      { key: "F10" },
      { key: "F11" },
      { key: "F13" },
      { key: "F14" },
    ];
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      currentPayload({ [MUTE]: five }),
    );
    const read = readShortcutOverrides();
    expect(read[MUTE]).toHaveLength(MAX_BINDING_SLOTS);
    expect(loggedMessages()).toEqual([
      `shortcut-overrides-dropped: ${String(five.length - MAX_BINDING_SLOTS)}`,
    ]);
  });

  it("aggregates several bad entries into ONE warn", () => {
    writeRaw(
      `${SHORTCUT_OVERRIDES_KEY}::${ALICE}`,
      corruptPayload({
        PLAYER_NOT_A_COMMAND: [{ key: "F8" }],
        [MUTE]: [{ key: "" }, { key: "Escape" }, F9],
      }),
    );
    expect(readShortcutOverrides()).toEqual({ [MUTE]: [F9] });
    // 1 unknown id + 2 rejected bindings, reported once: a corrupt payload is
    // one incident, not one log line per damaged entry.
    expect(loggedMessages()).toEqual(["shortcut-overrides-dropped: 3"]);
  });

  it("returns {} with no log when nothing is stored", () => {
    expect(readShortcutOverrides()).toEqual({});
    expect(captureErrorMock).not.toHaveBeenCalled();
  });
});

describe("write failures are reported, not thrown", () => {
  it("returns false and does not throw when setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });

    let result: boolean | undefined;
    expect(() => {
      result = writeShortcutOverrides({ [MUTE]: [F9] });
    }).not.toThrow();
    expect(result).toBe(false);
    // safeLocalStorageSet owns the log; storage.ts must not add a second entry.
    expect(loggedMessages()).toEqual([
      "shortcut-overrides-write-failed:QuotaExceededError",
    ]);
  });

  it("readShortcutOverrides never throws when getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    let result: unknown;
    expect(() => {
      result = readShortcutOverrides();
    }).not.toThrow();
    expect(result).toEqual({});
  });

  it("does not double-log when BOTH the write and the verification read fail", () => {
    // Blocked storage usually fails both calls. The read here is an internal
    // detail of the write, so only safeLocalStorageSet may report it — one
    // failure must produce one warn, not a write-failed plus a read-failed pair.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(writeShortcutOverrides({ [MUTE]: [F9] })).toBe(false);
    expect(loggedMessages()).toEqual([
      "shortcut-overrides-write-failed:QuotaExceededError",
    ]);
  });
});
