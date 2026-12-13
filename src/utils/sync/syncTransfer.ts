/**
 * LOCAL settings export / import — the file-based sibling of the R2 sync.
 *
 * Why this exists: a device that cannot (or will not) reach the sync server
 * still needs a way to carry its preferences to another machine, and the
 * "back up before I reinstall" request has no answer at all today. A downloaded
 * JSON file is the smallest honest version of that: the user owns the bytes, no
 * server is involved, and nothing is uploaded.
 *
 * ## The allowlist is the boundary, in BOTH directions
 *
 * The export side can only ever contain `SYNCABLE_SETTING_KEYS` (the same 14
 * keys the cloud path publishes, see `./syncSettings`), and the import side
 * re-checks that allowlist against the FILE — an exported file can be edited by
 * hand, so its contents are user input, not a trusted document. A key outside
 * the allowlist (a token, machine-only state, or anything invented) is counted
 * as rejected and never written.
 *
 * ## One write path
 *
 * `applyImport` reuses `applySyncedSettings`, so an imported value is applied
 * exactly like a merged cloud value: live keys through their owning module's
 * setter (with the usual announcements), deferred keys to storage only. There
 * is no second write implementation that could skip a side effect.
 *
 * Nothing in this module throws: it runs from click handlers and reads
 * arbitrary user files.
 */

import { captureError } from "../errorLog";
import {
  SYNCABLE_SETTING_KEYS,
  applySyncedSettings,
  classifySettingValue,
  collectSyncableSettings,
} from "./syncSettings";

/** Error-log source; keeps every line of this feature greppable. */
const LOG_SOURCE = "sync/transfer";

/** Marker so a hand-edited file from another app is rejected by name. */
export const EXPORT_APP = "drplay" as const;
export const EXPORT_KIND = "settings-export" as const;
/** Bump only for a BREAKING shape change: older builds must say "unsupported". */
export const EXPORT_VERSION = 1 as const;

/**
 * The whole file. Deliberately flat and boring: `settings` holds the RAW stored
 * strings (never parsed), so an import writes back exactly the bytes the source
 * machine had — no re-serialisation, no key-order surprises.
 */
export interface SettingsExportDoc {
  app: "drplay";
  kind: "settings-export";
  v: 1;
  /** ISO UTC timestamp of the export (informational; never used for merging). */
  exportedAt: string;
  settings: Record<string, unknown>;
}

/** Why a picked file was refused. One value per structural check, in order. */
export type ExportRejection =
  | "invalid-json"
  | "not-an-object"
  | "wrong-app"
  | "wrong-kind"
  | "unsupported-version"
  | "bad-settings";

export type ExportParseResult =
  { ok: true; doc: SettingsExportDoc } | { ok: false; reason: ExportRejection };

/**
 * What an import WOULD do, computed before anything is written so the user can
 * be shown a real count and can still cancel with zero effect.
 */
export interface ImportPlan {
  /** Allowlisted keys whose value differs from what this machine stores now. */
  toApply: Record<string, { value: string }>;
  /** Allowlisted keys that already hold exactly this value. */
  unchanged: string[];
  /** Keys outside the allowlist (token / machine-only / invented). */
  rejectedKeys: string[];
  /** Allowlisted keys whose value is not a string or not accepted by that key. */
  invalidValues: string[];
  /** True when nothing would be written. */
  isEmpty: boolean;
}

/** The allowlist as a lookup. Derived, never re-typed: one source of truth. */
const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set(SYNCABLE_SETTING_KEYS);

/**
 * Build the export document from what this machine actually has.
 *
 * The allowlist filter is applied AGAIN here (it is already applied inside
 * `collectSyncableSettings`) for the same reason `buildSettingsDoc` re-applies
 * it: this is the last function before the bytes become a file a user can share,
 * so even a future caller that hands in a hand-built record cannot publish a
 * token.
 */
export function buildSettingsExport(nowIso: string): SettingsExportDoc {
  const collected = collectSyncableSettings();
  const settings: Record<string, unknown> = {};
  for (const key of SYNCABLE_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(collected, key)) continue;
    settings[key] = collected[key];
  }
  return {
    app: EXPORT_APP,
    kind: EXPORT_KIND,
    v: EXPORT_VERSION,
    exportedAt: nowIso,
    settings,
  };
}

/** Narrow an unknown JSON value to a plain object (arrays excluded on purpose). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a picked file into a document, or say exactly why it is not one.
 *
 * Only STRUCTURE is checked here. Per-key validation belongs to `planImport`,
 * because that is the function that knows this machine's allowlist and current
 * values — a file full of foreign keys is still "a DrPlay settings export", it
 * just contributes nothing.
 */
export function parseSettingsExport(text: string): ExportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not a log-worthy error: the user simply picked the wrong file, and the UI
    // already tells them so. Nothing is written.
    return { ok: false, reason: "invalid-json" };
  }

  if (!isPlainObject(parsed)) return { ok: false, reason: "not-an-object" };
  if (parsed.app !== EXPORT_APP) return { ok: false, reason: "wrong-app" };
  if (parsed.kind !== EXPORT_KIND) return { ok: false, reason: "wrong-kind" };
  if (parsed.v !== EXPORT_VERSION) {
    return { ok: false, reason: "unsupported-version" };
  }
  if (!isPlainObject(parsed.settings)) {
    return { ok: false, reason: "bad-settings" };
  }

  return {
    ok: true,
    doc: {
      app: EXPORT_APP,
      kind: EXPORT_KIND,
      v: EXPORT_VERSION,
      // Informational only, so a missing/garbage timestamp is coerced rather
      // than made into a rejection reason this enum does not have.
      exportedAt:
        typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
      settings: parsed.settings,
    },
  };
}

/**
 * Decide what a document would change on THIS machine, without writing.
 *
 * Order matters: the allowlist is checked BEFORE the value, so a token key with
 * a plausible-looking value is reported as a key problem (the security-relevant
 * verdict), not as a value problem.
 */
export function planImport(doc: SettingsExportDoc): ImportPlan {
  const current = collectSyncableSettings();
  const toApply: Record<string, { value: string }> = {};
  const unchanged: string[] = [];
  const rejectedKeys: string[] = [];
  const invalidValues: string[] = [];

  for (const [key, value] of Object.entries(doc.settings)) {
    if (!SYNCABLE_KEY_SET.has(key)) {
      rejectedKeys.push(key);
      continue;
    }
    if (typeof value !== "string") {
      invalidValues.push(key);
      continue;
    }
    if (classifySettingValue(key, value) === "invalid") {
      invalidValues.push(key);
      continue;
    }
    // RAW string comparison, matching how the value is stored: a diff-free
    // import must not rewrite storage (and must not re-run a live setter).
    if (current[key] === value) {
      unchanged.push(key);
      continue;
    }
    toApply[key] = { value };
  }

  return {
    toApply,
    unchanged,
    rejectedKeys,
    invalidValues,
    isEmpty: Object.keys(toApply).length === 0,
  };
}

/**
 * Write the plan through the ONE shared write path.
 *
 * `applySyncedSettings` re-checks the allowlist per key and honours the
 * live/deferred split, so this function owns no policy of its own — it only
 * turns the resulting key lists into the two counts the toast shows.
 */
export function applyImport(plan: ImportPlan): {
  applied: number;
  skipped: number;
} {
  const result = applySyncedSettings(plan.toApply);
  return {
    applied: result.applied.length + result.deferred.length,
    skipped: plan.rejectedKeys.length + plan.invalidValues.length,
  };
}

/** Human-readable reason for the error log (never user data). */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Save text as a downloadable file, the way a WEBVIEW does it.
 *
 * This repo has no JS-side filesystem plugin (`plugin-fs` is not a dependency
 * and the Tauri capability set is unchanged): a right-click "Save as…" is the
 * webview's native download flow, driven by a Blob URL plus a synthetic click.
 * The user picks the destination through the OS dialog — there is no fixed
 * "settings folder" to choose in-app.
 *
 * Never throws: a runtime without `URL.createObjectURL` (an older webview, a
 * test env) logs and returns, because a failed download must not take the
 * Settings page down with it.
 */
export function downloadTextFile(filename: string, text: string): void {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "download-unsupported createObjectURL-missing",
    });
    return;
  }

  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([text], { type: "application/json" });
    url = URL.createObjectURL(blob);
    anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    // Keep the synthetic anchor out of the accessibility tree / tab order: it
    // exists only for the duration of the click.
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
  } catch (error) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `download-failed ${describeError(error)}`,
    });
  } finally {
    anchor?.remove();
    if (url !== null) {
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        // A leaked blob URL is cheap; throwing here would be worse than the
        // leak, and it would happen in a click handler.
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `revoke-failed ${describeError(error)}`,
        });
      }
    }
  }
}
