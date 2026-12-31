import { invoke } from "@tauri-apps/api/core";
import { captureError } from "./errorLog";
import {
  HHPANDA_GATE_ENABLED_KEY,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "./storageKeys";
import { STP_ROOT_SOURCE } from "./sieutamphimRoot";
import { SPORTS_ROOT_SOURCE } from "./sportsRoot";
import { SOURCE3_ROOT_SOURCE } from "./source3Root";

// Mirrors `HHPANDA_GATE_SHORTCUT_EVENT` in src-tauri/src/hhpanda_gate.rs.
export const HHPANDA_GATE_SHORTCUT_EVENT = "source-gate-shortcut";
export const HHPANDA_GATE_CHANGED_EVENT = "source-gate-changed";
export const HHPANDA_KEY_VERIFY_COMMAND = "verify_source_gate_key";
export const HHPANDA_KEY_VERIFY_TIMEOUT_MS = 5000;
export const HHPANDA_ROOT_SOURCE = "hhpanda";
const LOG_SOURCE = "hhpandaGate";

// Whole-machine, device-local setting (same contract as displaySettings):
// missing/corrupt storage means OFF; only the literal "true" means ON.
export function isHhpandaGateEnabled(): boolean {
  const saved = safeLocalStorageGet(
    HHPANDA_GATE_ENABLED_KEY,
    "hhpanda-gate-read",
    LOG_SOURCE,
  );
  return saved === "true";
}

function dispatchGateChanged(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  window.dispatchEvent(new Event(HHPANDA_GATE_CHANGED_EVENT));
}

export function setHhpandaGateEnabled(enabled: boolean): void {
  safeLocalStorageSet(
    HHPANDA_GATE_ENABLED_KEY,
    String(enabled),
    "hhpanda-gate-write",
    LOG_SOURCE,
  );
  dispatchGateChanged();
}

export function subscribeHhpandaGate(listener: () => void): () => void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {
      // Nothing was bound: no disposer work to do.
    };
  }
  const handleStorage = (event: StorageEvent): void => {
    if (event.key !== HHPANDA_GATE_ENABLED_KEY) return;
    listener();
  };
  window.addEventListener(HHPANDA_GATE_CHANGED_EVENT, listener);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(HHPANDA_GATE_CHANGED_EVENT, listener);
    window.removeEventListener("storage", handleStorage);
  };
}

function errorName(error: unknown): string {
  return error instanceof Error || error instanceof DOMException
    ? error.name
    : "unknown";
}

// The key itself is compared in Rust against a SHA-256 constant, so the
// plaintext never lives in the production bundle. Logs never include input.
export async function verifyHhpandaGateKey(input: string): Promise<boolean> {
  const key = input.trim();
  if (key.length === 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error("verify timed out");
        timeoutError.name = "TimeoutError";
        reject(timeoutError);
      }, HHPANDA_KEY_VERIFY_TIMEOUT_MS);
    });
    const verified = await Promise.race([
      invoke<boolean>(HHPANDA_KEY_VERIFY_COMMAND, { key }),
      timeout,
    ]);
    return verified;
  } catch (error: unknown) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: timedOut
        ? "hhpanda-key-verify-timeout"
        : `hhpanda-key-verify-failed:${errorName(error)}`,
    });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Guard for the hidden shared gate: every other root source is always allowed;
// HHPanda, SieuTamPhim and Sports roots are visible only while the gate is on.
export function isRootAllowedByHhpandaGate(root: { source?: string }): boolean {
  if (
    root.source === HHPANDA_ROOT_SOURCE ||
    root.source === STP_ROOT_SOURCE ||
    root.source === SPORTS_ROOT_SOURCE ||
    root.source === SOURCE3_ROOT_SOURCE
  ) {
    return isHhpandaGateEnabled();
  }
  return true;
}
