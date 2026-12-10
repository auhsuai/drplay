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
// 1. The overlay is `pointer-events-none`, and it is drawn EXACTLY over the file
//    list - the box `MainContent` marks with `[data-drop-region]` - not over the
//    window. A window-sized dashed border (the old `inset-0`) told the user the
//    whole app was the target: sidebar, player bar and title bar included. The
//    region's rect is measured on `enter`/`over` (throttled, see
//    DRAG_OVER_MEASURE_MS) and again on `resize`, then applied as inline
//    top/left/width/height. If the region swallows pointer events the drop
//    itself would target the overlay instead of the folder card underneath, and
//    every click during a stray drag would die on it - hence pointer-events-none.
// 2. A view with NO `[data-drop-region]` (Home, Liked, Settings, a playlist:
//    nothing on screen to drop ONTO) gets no overlay and no drop handling. A
//    blind drop would file the files into whatever folder happened to be open
//    behind that view, which is not something the user asked for.
// 3. The target folder is resolved AT DROP TIME: a hovered folder card
//    (`data-folder-id`, set by SongCard) wins, otherwise the folder that is open
//    is read from the store. A prop would freeze the folder the component
//    rendered with, and the user can navigate mid-drag.
// 4. A failed hit test (no `elementFromPoint`, jsdom, a non-folder pixel) is not
//    an error: it means "the open folder", which is the common drop.
// 5. A drop is a MIXED list: Windows hands over files and directories together.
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
/** The list container MainContent marks as the one visible drop target. */
const DROP_REGION_SELECTOR = "[data-drop-region]";
/** Probe radius: the cursor often sits in the gap between two cards, where a
 *  single elementFromPoint misses. 8px is wider than half of that gap. */
const HOVER_PROBE_OFFSET_PX = 8;
/** Tauri reports PHYSICAL pixels; elementFromPoint works in CSS pixels. */
const NO_SCALE_FACTOR = 1;
/** `over` fires on every pointer move. Measuring the region on each one would
 *  put a forced layout (getBoundingClientRect) behind every mouse move and stutter
 *  the drag, so re-measuring is capped to this window. `enter` always measures. */
const DRAG_OVER_MEASURE_MS = 100;

const LOG_SOURCE = "UploadDropZone";

/** The drop region's box, in CSS pixels, for the overlay's inline style. */
interface DropRegionRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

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

/**
 * The box the drop would land in, or null when this view has no file list.
 *
 * A missing region is a NORMAL state (Home / Liked / Settings / playlist), not a
 * failure: the caller renders no overlay and ignores the drop.
 */
function measureDropRegion(): DropRegionRect | null {
  const region = document.querySelector(DROP_REGION_SELECTOR);
  if (!region) return null;
  const rect = region.getBoundingClientRect();
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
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
  /** The region's last measured box; null = nothing to draw (no list on screen). */
  const [dropRect, setDropRect] = useState<DropRegionRect | null>(null);
  /** Date.now() of the last throttled `over` measure (0 = measure immediately). */
  const lastMeasureAtRef = useRef(0);
  /** Set by the cleanup: a drop that resolves after unmount must not queue. */
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!token) return;
    cancelledRef.current = false;
    let unlisten: (() => void) | null = null;

    /** Re-measures and re-renders the overlay; a vanished region hides it. */
    const syncOverlay = (): void => {
      lastMeasureAtRef.current = Date.now();
      setDropRect(measureDropRegion());
    };

    const handleDrop = async (
      paths: string[],
      position: { x: number; y: number },
    ): Promise<void> => {
      if (isCancelled(cancelledRef) || paths.length === 0) return;
      // No visible list on this view: there is no target to drop onto, and
      // queueing into "whatever folder is open behind Home" would be a surprise.
      if (!document.querySelector(DROP_REGION_SELECTOR)) {
        void captureError({
          level: "info",
          source: LOG_SOURCE,
          message: `drop-ignored:no-drop-region:${String(paths.length)}`,
        });
        return;
      }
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
              // "hovering now". `enter` always measures so the overlay is
              // correct on its first frame; `over` re-measures at most once per
              // DRAG_OVER_MEASURE_MS because it fires on every pointer move.
              case "enter":
                setIsDragActive(true);
                syncOverlay();
                break;
              case "over": {
                if (
                  Date.now() - lastMeasureAtRef.current <
                  DRAG_OVER_MEASURE_MS
                ) {
                  break;
                }
                setIsDragActive(true);
                syncOverlay();
                break;
              }
              case "leave":
                setIsDragActive(false);
                setDropRect(null);
                break;
              case "drop":
                setIsDragActive(false);
                setDropRect(null);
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

  // A window resize while a drag is in flight moves the list: the overlay must
  // follow it, and the listener only exists between `enter` and `leave`/`drop`.
  // Removed by this cleanup on leave, on unmount, and when the drag ends.
  useEffect(() => {
    if (!isDragActive) return;
    const onResize = (): void => {
      setDropRect(measureDropRegion());
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, [isDragActive]);

  // No region on this view (or no drag): nothing to draw. The overlay is the
  // region's box, so its absence IS "no target".
  if (dropRect === null) return null;

  return (
    <div
      data-testid="upload-drop-overlay"
      // Decorative: the same information is in the OS drag cursor.
      aria-hidden="true"
      // Inline box instead of `inset-0`: the dashed border marks the file list
      // only, never the sidebar / player bar / title bar.
      style={{
        top: dropRect.top,
        left: dropRect.left,
        width: dropRect.width,
        height: dropRect.height,
      }}
      className="pointer-events-none fixed z-50 flex items-center justify-center rounded-xl bg-brand-primary/10 border-2 border-dashed border-brand-primary/60 transition-colors"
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
