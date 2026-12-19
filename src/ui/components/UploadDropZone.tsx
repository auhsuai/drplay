import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { db } from "../../db/db";
import { useDriveStore } from "../../store/driveStore";
import { getActiveAccountId } from "../../utils/activeAccount";
import { captureError } from "../../utils/errorLog";
import {
  findSharedRoot,
  resolveFolderPermissions,
} from "../../utils/rootPermissions";
import { rootSource, type RootFolder } from "../../utils/rootFolders";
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
// 1. The outline is a CSS overlay over the content area, mounted INTO the
//    non-scrolling frame `MainContent` marks with `[data-drop-host]`, pinned to
//    the frame's left/right/bottom edges and starting at the header block's
//    height. Nothing is measured on screen: that frame's edges are the sidebar,
//    the window and the player bar, so they cannot ride the content, and the only
//    number - the list's `offsetTop` in the flow - is scroll-invariant too.
//    Earlier versions clipped the list's own rect to header/scrollport, which
//    drew a border whose top edge drifted. It is `pointer-events-none`, so a drop
//    and every click still reach the folder card underneath.
//    While the drag is over a folder card, the same border is drawn on THAT
//    card's box (its rect inside the frame, re-measured on every animation
//    frame), so the user sees which folder will receive the files. Border only:
//    no icon, no label - the OS drag cursor already carries the hint.
// 2. A view with NO `[data-drop-host]` (Home, Liked, Settings, a playlist:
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

/** The frame around the file list, owned by `MainContent`; it never scrolls. */
const DROP_HOST_SELECTOR = "[data-drop-host]";
/** The list container inside that frame; its `offsetTop` is the header's height. */
const DROP_REGION_SELECTOR = "[data-drop-region]";
/** Attribute SongCard sets on folder cards only (the drop target list). */
const FOLDER_HIT_SELECTOR = "[data-folder-id]";
/** Probe radius: the cursor often sits in the gap between two cards, where a
 *  single elementFromPoint misses. 8px is wider than half of that gap. */
const HOVER_PROBE_OFFSET_PX = 8;
/** Tauri reports PHYSICAL pixels; elementFromPoint works in CSS pixels. */
const NO_SCALE_FACTOR = 1;

const LOG_SOURCE = "UploadDropZone";

/**
 * Shared roots are read-only for uploads unless Drive explicitly granted
 * `canAddChildren` on the target folder. Non-shared roots keep the existing
 * unconditional behavior. Nested shared folders fall back to denied when
 * their row capabilities cannot be read (deny-by-default, never guess true).
 */
async function canUploadIntoTarget(targetFolderId: string): Promise<boolean> {
  const state = useDriveStore.getState();
  const rootFolders = (state.rootFolders as RootFolder[] | undefined) ?? [];
  if (rootFolders.length === 0) return true;
  const folderHistory =
    (state.folderHistory as { id: string; name: string }[] | undefined) ?? [];
  // Telegram roots are read-only: deny drops into the open root and onto a
  // Telegram root card from any view.
  const permissions = resolveFolderPermissions({
    currentFolderId: state.currentFolderId,
    folderHistory,
    rootFolders,
  });
  if (permissions.isTelegramContext === true) return false;
  const targetRoot = rootFolders.find((root) => root.id === targetFolderId);
  if (targetRoot !== undefined && rootSource(targetRoot) === "telegram") {
    return false;
  }
  const sharedRoot = findSharedRoot(
    state.currentFolderId,
    folderHistory,
    rootFolders,
  );
  if (sharedRoot === null) return true;
  if (
    targetFolderId === state.currentFolderId &&
    targetFolderId === sharedRoot.id
  ) {
    return sharedRoot.capabilities?.canAddChildren === true;
  }
  try {
    const row = await db.files.get([getActiveAccountId(), targetFolderId]);
    return row?.capabilities?.canAddChildren === true;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `drop-capability-read-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
    });
    return false;
  }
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

/** The frame the outline may cover, and the top edge to start at. */
interface DropTarget {
  host: HTMLElement;
  /** `[data-drop-region]`'s in-flow `offsetTop` = the header block's height. */
  topPx: number;
}

/**
 * The frame to cover plus the outline's top edge, or null when this view has no
 * list to drop onto.
 *
 * `offsetTop` is the region's position in the DOCUMENT FLOW, measured from its
 * `offsetParent` (`MainContent`'s `position: relative` <main>) - not a screen
 * coordinate, so it is never reduced by `scrollTop` and cannot drift while the
 * list scrolls. Sticky chrome keeps its space in the flow, so the region's
 * offsetTop IS the header block's height: the outline starts exactly under the
 * "Name / Date modified / Size" band without knowing which element that band is.
 * `<main>` is the content column's only `flex-1` child, so main's top edge and
 * the host's top edge are the same line - the number needs no correction.
 */
function findDropTarget(): DropTarget | null {
  const host = document.querySelector(DROP_HOST_SELECTOR);
  if (!(host instanceof HTMLElement)) return null;
  const region = host.querySelector(DROP_REGION_SELECTOR);
  if (!(region instanceof HTMLElement)) return null;
  return { host, topPx: region.offsetTop };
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

/** The folder card the drag is over, and its box inside the drop frame. */
interface HoveredCard {
  id: string;
  /** Card rect translated into the host's coordinates, in CSS px. */
  rect: { left: number; top: number; width: number; height: number };
}

/** The card element for `folderId` inside the frame, or null when the hit test
 *  resolved an id that is not a card in this view (nothing to outline). */
function findFolderCard(
  host: HTMLElement,
  folderId: string,
): HTMLElement | null {
  for (const card of host.querySelectorAll(FOLDER_HIT_SELECTOR)) {
    if (
      card instanceof HTMLElement &&
      card.getAttribute("data-folder-id") === folderId
    ) {
      return card;
    }
  }
  return null;
}

function sameRect(a: HoveredCard["rect"], b: HoveredCard["rect"]): boolean {
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  );
}

/**
 * The card under the cursor plus its box in the frame's coordinates.
 *
 * The rect is read from the live layout on every frame on purpose: the pointer
 * arrives in physical pixels, but a list that scrolled or reflowed between two
 * `over` events must still show the box the card occupies NOW. When neither the
 * id nor a single number moved, the previous object is returned so React bails
 * out instead of re-rendering on every pixel of the drag.
 */
function resolveHoveredCard(
  position: { x: number; y: number },
  host: HTMLElement,
  current: HoveredCard | null,
): HoveredCard | null {
  try {
    const folderId = hitTestFolderId(position);
    if (folderId === null) return null;
    const card = findFolderCard(host, folderId);
    if (card === null) return null;
    const cardRect = card.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const rect = {
      left: cardRect.left - hostRect.left,
      top: cardRect.top - hostRect.top,
      width: cardRect.width,
      height: cardRect.height,
    };
    if (
      current !== null &&
      current.id === folderId &&
      sameRect(current.rect, rect)
    ) {
      return current;
    }
    return { id: folderId, rect };
  } catch (err: unknown) {
    // The outline is cosmetic: a failed measurement leaves the border where it
    // was, and the drop itself never depends on this box.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `drop-hover-measure-failed:${err instanceof Error || err instanceof DOMException ? err.name : "unknown"}`,
    });
    return current;
  }
}

interface UploadDropZoneProps {
  /** Signed-out drags would only produce auth failures per file. */
  token: string | null;
}

export function UploadDropZone({ token }: UploadDropZoneProps) {
  const { t } = useTranslation();
  /** What to cover; null = no overlay (no list on this view, or no drag). */
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  /** The folder card the drag is over; null = the border covers the whole area. */
  const [hoveredCard, setHoveredCard] = useState<HoveredCard | null>(null);
  /** Set by the cleanup: a drop that resolves after unmount must not queue. */
  const cancelledRef = useRef(false);
  /** Mirror of `hoveredCard`: the frame callback compares against the last
   *  committed box without doing DOM work inside a state updater. */
  const hoveredCardRef = useRef<HoveredCard | null>(null);
  /** The frame the next hover probe runs in; at most one is ever pending. */
  const hoverFrameRef = useRef<number | null>(null);
  /** Latest pointer position (physical px): the frame reads it, then keeps it
   *  until a newer `over` replaces it. */
  const hoverPointerRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!token) return;
    cancelledRef.current = false;
    let unlisten: (() => void) | null = null;

    const commitHoveredCard = (next: HoveredCard | null): void => {
      if (hoveredCardRef.current === next) return;
      hoveredCardRef.current = next;
      setHoveredCard(next);
    };

    const cancelHoverProbe = (): void => {
      if (hoverFrameRef.current !== null) {
        window.cancelAnimationFrame(hoverFrameRef.current);
        hoverFrameRef.current = null;
      }
      hoverPointerRef.current = null;
    };

    const clearHoveredCard = (): void => {
      cancelHoverProbe();
      commitHoveredCard(null);
    };

    // `over` fires far more often than the screen can show. Keeping only the
    // last pointer and probing once per frame is what stops the hit test and
    // the measurement from running on every pixel of the drag.
    const scheduleHoverProbe = (position: { x: number; y: number }): void => {
      hoverPointerRef.current = position;
      if (hoverFrameRef.current !== null) return;
      hoverFrameRef.current = window.requestAnimationFrame(() => {
        hoverFrameRef.current = null;
        const pointer = hoverPointerRef.current;
        if (pointer === null) return;
        const target = findDropTarget();
        commitHoveredCard(
          target === null
            ? null
            : resolveHoveredCard(pointer, target.host, hoveredCardRef.current),
        );
      });
    };

    const handleDrop = async (
      paths: string[],
      position: { x: number; y: number },
    ): Promise<void> => {
      if (isCancelled(cancelledRef) || paths.length === 0) return;
      // No list on this view: there is no target to drop onto, and queueing into
      // "whatever folder is open behind Home" would be a surprise.
      if (findDropTarget() === null) {
        void captureError({
          level: "info",
          source: LOG_SOURCE,
          message: `drop-ignored:no-drop-host:${String(paths.length)}`,
        });
        return;
      }
      const parentId =
        hitTestFolderId(position) ?? useDriveStore.getState().currentFolderId;
      const uploadAllowed = await canUploadIntoTarget(parentId);
      if (isCancelled(cancelledRef)) return;
      if (!uploadAllowed) {
        void captureError({
          level: "info",
          source: LOG_SOURCE,
          message: "drop-ignored:upload-denied",
        });
        return;
      }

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
              case "enter":
                // A fresh drag starts with no card hovered: the border belongs
                // to the whole area until the pointer sits on a card.
                clearHoveredCard();
                setDropTarget(findDropTarget());
                break;
              // `over` fires on every pointer move: the outline is only re-read
              // once per frame (see `scheduleHoverProbe`), and a list that
              // appeared after `enter` is still picked up here.
              case "over":
                setDropTarget((current) => current ?? findDropTarget());
                scheduleHoverProbe(payload.position ?? { x: 0, y: 0 });
                break;
              case "leave":
                clearHoveredCard();
                setDropTarget(null);
                break;
              case "drop":
                clearHoveredCard();
                setDropTarget(null);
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
      // A probe that runs after unmount would measure detached DOM: cancel it.
      cancelHoverProbe();
      unlisten?.();
    };
  }, [token, t]);

  // No list to cover (a view without one) or no drag: nothing to draw.
  if (dropTarget === null) return null;

  // A hovered folder card gets the border on its own box, so the drop target is
  // unmistakable while the rest of the list stays readable. Border only.
  if (hoveredCard !== null) {
    return createPortal(
      <div
        data-testid="upload-drop-folder-outline"
        // Decorative: the same information is in the OS drag cursor.
        aria-hidden="true"
        style={{
          left: `${String(hoveredCard.rect.left)}px`,
          top: `${String(hoveredCard.rect.top)}px`,
          width: `${String(hoveredCard.rect.width)}px`,
          height: `${String(hoveredCard.rect.height)}px`,
        }}
        className="pointer-events-none absolute z-50 rounded-xl bg-brand-primary/10 border-2 border-dashed border-brand-primary/60 transition-colors"
      />,
      dropTarget.host,
    );
  }

  // Portalled INTO the frame, so the box is the content area itself. Three edges
  // are pinned by CSS and only the top is a number - the header band's height -
  // which is a flow offset, not a screen coordinate, so scrolling the list
  // cannot move it. The border is the feedback: no icon, no label.
  return createPortal(
    <div
      data-testid="upload-drop-overlay"
      // Decorative: the same information is in the OS drag cursor.
      aria-hidden="true"
      style={{ top: `${String(dropTarget.topPx)}px` }}
      className="pointer-events-none absolute bottom-0 left-0 right-0 z-50 rounded-xl bg-brand-primary/10 border-2 border-dashed border-brand-primary/60 transition-colors"
    />,
    dropTarget.host,
  );
}
