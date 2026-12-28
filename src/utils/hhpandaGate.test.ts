// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  HHPANDA_GATE_CHANGED_EVENT,
  HHPANDA_KEY_VERIFY_COMMAND,
  HHPANDA_KEY_VERIFY_TIMEOUT_MS,
  isHhpandaGateEnabled,
  isRootAllowedByHhpandaGate,
  setHhpandaGateEnabled,
  subscribeHhpandaGate,
  verifyHhpandaGateKey,
} from "./hhpandaGate";
import { HHPANDA_GATE_ENABLED_KEY } from "./storageKeys";
import { captureError } from "./errorLog";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const VALID_KEY = "Gr@26Sq6%U3dG^r%m13u@@G3sgIQI*@G";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("hhpandaGate setting", () => {
  it("defaults to disabled when nothing is stored", () => {
    expect(isHhpandaGateEnabled()).toBe(false);
  });

  it("only treats the literal 'true' as enabled", () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "1");
    expect(isHhpandaGateEnabled()).toBe(false);
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "TRUE");
    expect(isHhpandaGateEnabled()).toBe(false);
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    expect(isHhpandaGateEnabled()).toBe(true);
  });

  it("persists across a module reload (restart) under the shared storage key", async () => {
    setHhpandaGateEnabled(true);
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBe("true");

    vi.resetModules();
    const fresh = await import("./hhpandaGate");
    expect(fresh.isHhpandaGateEnabled()).toBe(true);
  });

  it("notifies subscribers on same-window change and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeHhpandaGate(listener);

    setHhpandaGateEnabled(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    setHhpandaGateEnabled(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("forwards only storage events for its own key", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeHhpandaGate(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "some_other_key" }),
    );
    expect(listener).not.toHaveBeenCalled();

    window.dispatchEvent(
      new StorageEvent("storage", { key: HHPANDA_GATE_ENABLED_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("dispatches the same-window change event from the setter", () => {
    const listener = vi.fn();
    window.addEventListener(HHPANDA_GATE_CHANGED_EVENT, listener);
    setHhpandaGateEnabled(true);
    window.removeEventListener(HHPANDA_GATE_CHANGED_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("logs a context warning and keeps the previous state when storage throws", () => {
    const spy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    try {
      expect(isHhpandaGateEnabled()).toBe(false);
      expect(mockedCaptureError).toHaveBeenCalledWith({
        level: "warn",
        source: "hhpandaGate",
        message: "hhpanda-gate-read-failed:SecurityError",
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("verifyHhpandaGateKey", () => {
  it("rejects empty or whitespace-only input without calling the backend", async () => {
    await expect(verifyHhpandaGateKey("")).resolves.toBe(false);
    await expect(verifyHhpandaGateKey("   \t\n")).resolves.toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("trims only the outer whitespace and forwards the exact key to the Rust command", async () => {
    mockedInvoke.mockResolvedValueOnce(true);

    await expect(verifyHhpandaGateKey(`  ${VALID_KEY} \n`)).resolves.toBe(true);

    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    expect(mockedInvoke).toHaveBeenCalledWith(HHPANDA_KEY_VERIFY_COMMAND, {
      key: VALID_KEY,
    });
  });

  it("returns false for a wrong key reported by the backend without logging the input", async () => {
    mockedInvoke.mockResolvedValueOnce(false);
    const wrongKey = "wrong-key-must-not-be-logged";

    await expect(verifyHhpandaGateKey(wrongKey)).resolves.toBe(false);

    expect(mockedCaptureError).not.toHaveBeenCalled();
    expect(JSON.stringify(mockedCaptureError.mock.calls)).not.toContain(
      wrongKey,
    );
  });

  it("returns false and logs contextual failure when the backend call rejects, without leaking the key", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("ipc down"));

    await expect(verifyHhpandaGateKey(VALID_KEY)).resolves.toBe(false);

    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("hhpandaGate");
    expect(logged).toContain("hhpanda-key-verify-failed");
    expect(logged).not.toContain(VALID_KEY);
  });

  it("returns false and logs a timeout when the backend never answers", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementationOnce(() => new Promise(() => undefined));

    const pending = verifyHhpandaGateKey(VALID_KEY);
    await vi.advanceTimersByTimeAsync(HHPANDA_KEY_VERIFY_TIMEOUT_MS);

    await expect(pending).resolves.toBe(false);
    expect(mockedCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpandaGate",
        message: "hhpanda-key-verify-timeout",
      }),
    );
  });
});

describe("isRootAllowedByHhpandaGate", () => {
  it("always allows non-HHPanda roots", () => {
    expect(isRootAllowedByHhpandaGate({ source: "google" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({ source: "telegram" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({ source: "shared" })).toBe(true);
    expect(isRootAllowedByHhpandaGate({})).toBe(true);
  });

  it("hides the HHPanda root while the gate is disabled and shows it when enabled", () => {
    expect(isRootAllowedByHhpandaGate({ source: "hhpanda" })).toBe(false);

    setHhpandaGateEnabled(true);
    expect(isRootAllowedByHhpandaGate({ source: "hhpanda" })).toBe(true);

    setHhpandaGateEnabled(false);
    expect(isRootAllowedByHhpandaGate({ source: "hhpanda" })).toBe(false);
  });
});
