import type { TFunction } from "i18next";
import type { SyncResultKind } from "../../../../utils/sync/syncState";
import { STATUS_TEXT_KEYS } from "./constants";

/** Error NAME only: a DOM/IndexedDB message can quote a path or a row payload. */
export function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/**
 * Count pins defensively: a collections document from before Pin to Top has no
 * `pins` key, so the runtime shape is checked instead of trusting the type.
 */
export function countPins(collections: { pins?: unknown }): number {
  return Array.isArray(collections.pins) ? collections.pins.length : 0;
}

/** One status line per engine outcome, or the running / never / unconfigured copy. */
export function syncStatusText(
  t: TFunction,
  state: {
    isSyncing: boolean;
    isConfigured: boolean;
    status: { at: number | null; result: SyncResultKind | null };
  },
): string {
  if (state.isSyncing) return t("settings.sync_status_running");
  // An unconfigured Worker makes every request a no-op, so saying "never
  // synced" (or a stale `ok`) would describe something that cannot happen.
  if (!state.isConfigured) return t("settings.sync_status_not_configured");
  if (state.status.result === null) return t("settings.sync_status_never");
  return t(STATUS_TEXT_KEYS[state.status.result]);
}
