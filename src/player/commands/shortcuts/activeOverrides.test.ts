/**
 * The session snapshot is the seam every consumer reads, so these tests pin the
 * two properties a UI cannot recover from if they break: a commit goes through
 * storage exactly once AND becomes live even when storage refuses the write,
 * and one throwing subscriber cannot stop the others from seeing the change.
 *
 * Node environment on purpose: this module must stay React-free, and running
 * without a DOM is the cheapest proof that it is.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// storage is the only layer allowed to touch localStorage, so it is mocked
// here: these tests are about the in-memory contract, and a real Storage would
// make the "write returns false" case impossible to express.
const { readMock, writeMock } = vi.hoisted(() => ({
  readMock: vi.fn<() => Record<string, readonly { key: string }[]>>(() => ({})),
  writeMock: vi.fn<(next: unknown) => boolean>(() => true),
}));

vi.mock("./storage", () => ({
  readShortcutOverrides: readMock,
  writeShortcutOverrides: writeMock,
}));

// captureError writes to IndexedDB, which a node-environment test has no
// database for; mocking it also lets the throwing-listener case assert the log.
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: { level?: string; message: string }) => void>(
    () => undefined,
  ),
}));

vi.mock("../../../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

import {
  __resetOverridesForTest,
  commitOverrides,
  getOverrides,
  hydrateOverrides,
  subscribeOverrides,
} from "./activeOverrides";
import type { ShortcutOverrides } from "./override";

const MUTE = "PLAYER_MUTE";

const F9_ONLY: ShortcutOverrides = { [MUTE]: [{ key: "F9" }] };

beforeEach(() => {
  __resetOverridesForTest();
  readMock.mockReset();
  readMock.mockReturnValue({});
  writeMock.mockReset();
  writeMock.mockReturnValue(true);
  captureErrorMock.mockReset();
});

describe("getOverrides — the initial snapshot", () => {
  it("is empty before anything is hydrated", () => {
    expect(getOverrides()).toEqual({});
  });
});

describe("commitOverrides — one write, one notify", () => {
  it("writes through storage, adopts the snapshot and notifies once", () => {
    const listener = vi.fn();
    subscribeOverrides(listener);

    expect(commitOverrides(F9_ONLY)).toBe(true);

    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock).toHaveBeenCalledWith(F9_ONLY);
    expect(getOverrides()).toEqual(F9_ONLY);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("keeps the choice live and returns false when the write does not land", () => {
    // A blocked/quota-full storage must not make the settings screen look like
    // it ignored the user: the chord works until the app restarts, and the
    // `false` return is what tells the caller to toast that caveat.
    writeMock.mockReturnValue(false);
    const listener = vi.fn();
    subscribeOverrides(listener);

    expect(commitOverrides(F9_ONLY)).toBe(false);

    expect(getOverrides()).toEqual(F9_ONLY);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("adopts an explicit empty list as a real value, not as 'unset'", () => {
    const cleared: ShortcutOverrides = { [MUTE]: [] };
    commitOverrides(cleared);
    expect(getOverrides()).toEqual(cleared);
  });
});

describe("hydrateOverrides — read once, replay forever", () => {
  it("reads storage once and a second call reuses the snapshot", () => {
    readMock.mockReturnValue(F9_ONLY);

    expect(hydrateOverrides()).toEqual(F9_ONLY);
    expect(hydrateOverrides()).toEqual(F9_ONLY);

    // The StrictMode double-effect is the reason this matters: a second read
    // would also mean a second notify on every mount.
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(getOverrides()).toEqual(F9_ONLY);
  });

  it("notifies subscribers with the loaded value", () => {
    readMock.mockReturnValue(F9_ONLY);
    const seen: ShortcutOverrides[] = [];
    subscribeOverrides(() => {
      seen.push(getOverrides());
    });

    hydrateOverrides();

    expect(seen).toEqual([F9_ONLY]);
  });

  it("does not re-read after a commit", () => {
    hydrateOverrides();
    readMock.mockClear();

    commitOverrides(F9_ONLY);

    expect(readMock).not.toHaveBeenCalled();
    expect(getOverrides()).toEqual(F9_ONLY);
  });
});

describe("subscribeOverrides — dispatch is isolated", () => {
  it("stops calling a listener that unsubscribed", () => {
    const kept = vi.fn();
    const removed = vi.fn();
    const unsubscribe = subscribeOverrides(removed);
    subscribeOverrides(kept);

    unsubscribe();
    commitOverrides(F9_ONLY);

    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("survives a listener that unsubscribes itself mid-dispatch", () => {
    const after = vi.fn();
    const unsubscribeSelf = subscribeOverrides(() => {
      unsubscribeSelf();
    });
    subscribeOverrides(after);

    commitOverrides(F9_ONLY);
    // The snapshot copy is what makes this safe: mutating the live Set while
    // iterating it would skip the next listener.
    expect(after).toHaveBeenCalledTimes(1);

    commitOverrides({});
    expect(after).toHaveBeenCalledTimes(2);
  });

  it("reports a throwing listener once and still calls the ones after it", () => {
    const boom = new Error("menu rebuild failed");
    const throwing = vi.fn(() => {
      throw boom;
    });
    const after = vi.fn();
    subscribeOverrides(throwing);
    subscribeOverrides(after);

    // commit itself must not throw at the settings screen.
    expect(() => commitOverrides(F9_ONLY)).not.toThrow();

    expect(throwing).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    const logged = captureErrorMock.mock.calls[0]?.[0];
    expect(logged?.level).toBe("warn");
    // Error name/message only: the thrown value is arbitrary third-party code.
    expect(logged?.message).toContain("menu rebuild failed");
    expect(logged?.message).toContain("Error");
  });
});

describe("__resetOverridesForTest", () => {
  it("clears both the snapshot and the listeners", () => {
    const listener = vi.fn();
    subscribeOverrides(listener);
    commitOverrides(F9_ONLY);

    __resetOverridesForTest();

    expect(getOverrides()).toEqual({});
    // A listener left behind would leak into the next test's assertions.
    commitOverrides({});
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
