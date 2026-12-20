/**
 * Local export writing: build the three-document backup and save text through
 * the OS save dialog (the only write path).
 */

import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";

import { captureError } from "../../errorLog";
import {
  emptyCollectionsDoc,
  emptySettingsDoc,
  emptyWatchDoc,
} from "../syncDocs";
import { buildLocalSettingsDoc } from "../syncSettings";
import { collectCollectionsDoc, collectWatchDoc } from "../syncRows";
import {
  EXPORT_APP,
  EXPORT_VERSION,
  LOG_SOURCE,
  SYNC_EXPORT_KIND,
  errorKind,
} from "./types";
import type {
  SaveFileOutcome,
  SaveTextFileOptions,
  SyncExportDoc,
} from "./types";

/**
 * Build the full export: what this machine would publish to the cloud, right now.
 *
 * Every piece comes from the sync path's own readers (`buildLocalSettingsDoc`,
 * `collectWatchDoc`, `collectCollectionsDoc`), so the file cannot contain
 * something a push would not: the settings allowlist, the track allowlist and
 * the "no `coverImage`" rule are all enforced where they already were, instead
 * of being re-implemented for the export.
 *
 * Never throws: the collectors already swallow their own failures, and the last
 * thing a click handler needs is a rejected promise over an empty database.
 */
export async function buildSyncExport(
  nowIso: string,
  email: string,
): Promise<SyncExportDoc> {
  try {
    // Sequential on purpose: three IndexedDB reads one after another cost a few
    // milliseconds and keep a failure attributable to one collector.
    const settings = buildLocalSettingsDoc(nowIso);
    const watch = await collectWatchDoc(email, nowIso);
    const collections = await collectCollectionsDoc(email, nowIso);
    return {
      app: EXPORT_APP,
      kind: SYNC_EXPORT_KIND,
      v: EXPORT_VERSION,
      exportedAt: nowIso,
      documents: {
        settings,
        "history-watch": watch,
        "history-collections": collections,
      },
    };
  } catch (error) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `build-export-failed error=${errorKind(error)}`,
    });
    // An empty file is honest ("this machine published nothing"); a thrown
    // error would leave the user without any backup at all.
    return {
      app: EXPORT_APP,
      kind: SYNC_EXPORT_KIND,
      v: EXPORT_VERSION,
      exportedAt: nowIso,
      documents: {
        settings: emptySettingsDoc(nowIso),
        "history-watch": emptyWatchDoc(nowIso),
        "history-collections": emptyCollectionsDoc(nowIso),
      },
    };
  }
}

/**
 * Save text to the path the user picks in the OS save dialog.
 *
 * ## Why this is the ONLY write path
 *
 * A downloaded file must never be thrown into a folder the app chose for the
 * user (a browser-style "Downloads" drop). The export therefore always opens the
 * OS save dialog first: the user owns the folder, owns the file name, and can
 * rename or relocate the file before a single byte is written.
 *
 * ## Why no extra scope is needed
 *
 * The picked path is not inside the capability's `$DOWNLOAD/**` write scope, and
 * it does not have to be: the dialog plugin's `save` command registers the
 * chosen file in the runtime fs scope (`window.try_fs_scope().allow_file(path)`
 * in tauri-plugin-dialog's `src/commands.rs`, the `save` command), so the
 * follow-up `writeFile` is allowed by the plain `fs:allow-write-file` permission
 * this app already grants. Widening the static scope would let the app overwrite
 * files the user never chose.
 *
 * ## Cancelling is a DECISION, not an error
 *
 * `save` answering `null` means the user closed the dialog. That is reported as
 * `"cancelled"` with no log and no write — the caller must stay silent about it.
 * Only a dialog failure or a failed write is `"failed"`, and the error log gets
 * the error NAME only: the path is the user's business (a folder name can be a
 * name), and the file content never goes near a log.
 *
 * Never rejects: this runs from a click handler, so every branch is a value.
 */
export async function saveTextFile(
  options: SaveTextFileOptions,
): Promise<SaveFileOutcome> {
  let path: string | null;
  try {
    path = await save({
      title: options.title,
      defaultPath: options.suggestedName,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
  } catch (error) {
    await captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `save-dialog-failed error=${errorKind(error)}`,
    });
    return "failed";
  }

  // Closed by the user: nothing was written, nothing is wrong.
  if (path === null) return "cancelled";

  try {
    // `writeFile` takes bytes, so the JSON text is encoded here rather than in
    // the caller: one place owns "what the file actually contains".
    await writeFile(path, new TextEncoder().encode(options.text));
  } catch (error) {
    await captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `save-write-failed error=${errorKind(error)}`,
    });
    return "failed";
  }

  return "saved";
}
