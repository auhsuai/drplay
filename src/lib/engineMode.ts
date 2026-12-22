import { invoke } from "@tauri-apps/api/core";
import { captureError } from "../utils/errorLog";

const LOGGER_SOURCE = "engineMode";
const FALLBACK_STATUS_COMMAND = "get_mpv_fallback_status";

function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    const serialized = JSON.stringify(value) as string | undefined;
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Read-only engine mode check for features the legacy sidecar cannot support
 * (PiP: it publishes no ACTIVE_SURFACE and cannot retarget). Uses the existing
 * `get_mpv_fallback_status` command's `engine` field. Any read/parse failure
 * logs a warning and falls back to false (libmpv path unchanged): a broken
 * status read must never lock out PiP on the default engine.
 */
export async function isLegacyPlayerEngine(): Promise<boolean> {
  try {
    const payload: unknown = await invoke(FALLBACK_STATUS_COMMAND);
    if (typeof payload !== "object" || payload === null) {
      void captureError({
        level: "warn",
        source: LOGGER_SOURCE,
        message: `engine-mode-read-malformed: ${describe(payload)}`,
      });
      return false;
    }
    const engine = (payload as Record<string, unknown>)["engine"];
    if (engine === "legacy") return true;
    if (engine === "libmpv" || engine === "unavailable") return false;
    void captureError({
      level: "warn",
      source: LOGGER_SOURCE,
      message: `engine-mode-read-malformed: engine=${describe(engine)}`,
    });
    return false;
  } catch (e: unknown) {
    void captureError({
      level: "warn",
      source: LOGGER_SOURCE,
      message: `engine-mode-read-failed: ${describe(e)}`,
    });
    return false;
  }
}
