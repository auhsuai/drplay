import { useEffect, useRef, useState } from "react";
import { UploadCloud } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { useDriveStore } from "../../store/driveStore";
import { captureError } from "../../utils/errorLog";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { enqueueUploads } from "../../utils/uploadQueue";
import { uploadErrorKey } from "../../utils/uploadErrors";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import {
  folderUploadErrorKey,
  folderUploadMessage,
} from "../../utils/uploadFolderFeedback";

// Drag files from Windows onto the app and upload them (P7).
//
// An OS drag is NOT a DOM drag: the WebView never fires `drop` for it, so the
// only entry point is `getCurrentWebview().onDragDropEvent` (Tauri 2). The
// listener is registered once, at app level, and released on unmount.
//
// Three decisions worth keeping:
//
// 1. The overlay is `pointer-events-none`. It covers the window while a drag is
//    in flight; if it swallowed pointer events the drop itself would target the
//    overlay instead of the folder card underneath, and every click during a
//    stray drag would die on it.
// 2. The target folder is resolved AT DROP TIME: a hovered folder card
//    (`data-folder-id`, set by SongCard) wins, otherwise the folder that is open
//    is read from the store. A prop would freeze the folder the component
//    rendered with, and the user can navigate mid-drag.
// 3. A failed hit test (no `elementFromPoint`, jsdom, a non-folder pixel) is not
//    an error: it means "the open folder", which is the common drop.
// 4. A drop is a MIXED list: Windows hands over files and directories together.
//    Each path is classified with `stat` first, so a dropped folder becomes a
//    folder batch (`startFolderUpload`) instead of being skipped as "not a file",
//    which is what happened while only single files could be uploaded.

/** The four payload shapes Tauri sends on this channel (`DragDropEvent`). */
interface DragDropPayload {
  type: "enter" | "over" | "drop" | "leave";
  paths?: string[];
  position?: { x: number; y: number };
}

/** Attribute SongCard sets on folder cards only (the drop target list). */
const FOLDER_HIT_SELECTOR = "[data-folder-id]";
/** Probe radius: the cursor often sits in the gap between two cards, where a
 *  single elementFromPoint misses. 8px is wider than half of that gap. */
const HOVER_PROBE_OFFSET_PX = 8;
/** Tauri reports PHYSICAL pixels; elementFromPoint works in CSS pixels. */
const NO_SCALE_FACTOR = 1;

const LOG_SOURCE = "UploadDropZone";

/**
 * True once the effect that owns `ref` has been cleaned up.
 *
 * A plain `if (cancelledRef.current)` after an `await` is narrowed away by
 * TypeScript (it still remembers the earlier "not cancelled" check), while at
 * runtime the cleanup CAN have flipped it during the await. Reading it through
 * a call keeps the check honest and the compiler quiet.
 */
function isCancelled(ref: { readonly current: boolean }): boolean {
  return ref.current;
}

/** Resolves the folder card under the cursor, or null when there is none. */
function hitTestFolderId(position: { x: number; y: number }): string | null {
  try {
    const scale = window.devicePixelRatio || NO_SCALE_FACTOR;
    const x = position.x / scale;
    const y = position.y / scale;
    const probes = [
      { x, y },
      { x, y: y - HOVER_PROBE_OFFSET_PX },
      { x, y: y + HOVER_PROBE_OFFSET_PX },
      { x: x - HOVER_PROBE_OFFSET_PX, y },
      { x: x + HOVER_PROBE_OFFSET_PX, y },
    ];
    for (const probe of probes) {
      const element = document.elementFromPoint(probe.x, probe.y);
      const folderId = element
        ?.closest(FOLDER_HIT_SELECTOR)
        ?.getAttribute("data-folder-id");
      if (folderId) return folderId;
    }
    return null;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `drop-hit-test-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
    });
    return null;
  }
}

interface UploadDropZoneProps {
  /** Signed-out drags would only produce auth failures per file. */
  token: string | null;
}

export function UploadDropZone({ token }: UploadDropZoneProps) {
  const { t } = useTranslation();
  const [isDragActive, setIsDragActive] = useState(false);
  /** Set by the cleanup: a drop that resolves after unmount must not queue. */
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!token) return;
    cancelledRef.current = false;
    let unlisten: (() => void) | null = null;

    const handleDrop = async (
      paths: string[],
      position: { x: number; y: number },
    ): Promise<void> => {
      if (isCancelled(cancelledRef) || paths.length === 0) return;
      const parentId =
        hitTestFolderId(position) ?? useDriveStore.getState().currentFolderId;

      // A drop carries files and DIRECTORIES in one list, and the queue is
      // file-only: `stat` (through `probeUploadPath`) is the one call that says
      // which is which. A path that cannot be read stays on the file side on
      // purpose - `toUploadFileInputs` owns the read/size gate and already turns
      // that into one "could not read" toast instead of a silent skip.
      const filePaths: string[] = [];
      const folderPaths: string[] = [];
      for (const path of paths) {
        const probe = await probeUploadPath(path);
        if (probe.kind === "not-a-file") folderPaths.push(path);
        else filePaths.push(path);
      }
      if (isCancelled(cancelledRef)) return;

      if (filePaths.length > 0) {
        const { files, rejection } = await toUploadFileInputs(filePaths);
        if (isCancelled(cancelledRef)) return;
        if (rejection) showErrorToast(t(uploadErrorKey(rejection.code)));
        if (files.length > 0) enqueueUploads(files, parentId);
      }

      // Folders one at a time: a scan/folder-create failure must not swallow the
      // rest of the drop, and `startFolderUpload` refuses overlapping runs anyway.
      for (const folderPath of folderPaths) {
        if (isCancelled(cancelledRef)) return;
        try {
          const outcome = await startFolderUpload(folderPath, parentId);
          if (isCancelled(cancelledRef)) return;
          showInfoToast(folderUploadMessage(outcome, t));
        } catch (err: unknown) {
          if (isCancelled(cancelledRef)) return;
          void captureError({
            level: "warn",
            source: LOG_SOURCE,
            message: `drop-folder-upload-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
          });
          showErrorToast(t(folderUploadErrorKey(err)));
        }
      }
    };

    const register = async (): Promise<void> => {
      try {
        const webview = getCurrentWebview();
        const fn = await webview.onDragDropEvent((event) => {
          const payload = event.payload as DragDropPayload;
          try {
            switch (payload.type) {
              // Tauri emits `enter` before the first `over`; both mean
              // "hovering now".
              case "enter":
              case "over":
                setIsDragActive(true);
                break;
              case "leave":
                setIsDragActive(false);
                break;
              case "drop":
                setIsDragActive(false);
                void handleDrop(
                  payload.paths ?? [],
                  payload.position ?? {
                    x: 0,
                    y: 0,
                  },
                );
                break;
              default:
                break;
            }
          } catch (err: unknown) {
            void captureError({
              level: "warn",
              source: LOG_SOURCE,
              message: `drop-event-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
            });
          }
        });
        // Registration may resolve after cleanup: release it immediately.
        if (cancelledRef.current) {
          fn();
          return;
        }
        unlisten = fn;
      } catch (err: unknown) {
        // Outside Tauri (a plain browser) `getCurrentWebview` throws and the
        // registration rejects. Drop support is optional; the app must boot.
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `drop-listener-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
        });
      }
    };

    void register();

    return () => {
      cancelledRef.current = true;
      unlisten?.();
    };
  }, [token, t]);

  if (!isDragActive) return null;

  return (
    <div
      data-testid="upload-drop-overlay"
      // Decorative: the same information is in the OS drag cursor.
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-brand-primary/10 border-2 border-dashed border-brand-primary/60 transition-colors"
    >
      <div className="flex flex-col items-center gap-3 rounded-2xl bg-white/90 dark:bg-[#1a1b1e]/90 px-8 py-6 shadow-2xl border border-gray-200 dark:border-white/10">
        <UploadCloud className="w-10 h-10 text-brand-primary" />
        <p className="text-base font-semibold text-gray-900 dark:text-white">
          {t("upload.drop_hint")}
        </p>
      </div>
    </div>
  );
}
