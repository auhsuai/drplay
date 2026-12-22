import {
  DOWNLOAD_FAB_MARGIN_PX,
  clampFabPosition,
  type FabPosition,
} from "./downloadFabPosition";

/**
 * Corner persistence and snapping for the floating upload button. It only
 * snaps to the two bottom corners, each inset by the same 16px margin as the
 * download FAB, and keeps its own localStorage key so the two buttons can
 * never restore the same coordinates.
 */

export type UploadFabCorner = "bottom-left" | "bottom-right";

/** How the floating upload button is positioned, or whether it is shown. */
export const UPLOAD_FAB_BEHAVIORS = [
  "fixed-left",
  "fixed-right",
  "free",
  "hidden",
] as const;
export type UploadFabBehavior = (typeof UPLOAD_FAB_BEHAVIORS)[number];
export const DEFAULT_UPLOAD_FAB_BEHAVIOR: UploadFabBehavior = "free";
export const UPLOAD_FAB_BEHAVIOR_STORAGE_KEY = "drplay.uploadFab.behavior";

export interface UploadFabSnapResult {
  corner: UploadFabCorner;
  position: FabPosition;
}

export const UPLOAD_FAB_STORAGE_KEY = "drplay.uploadFab.corner";
/** Whether the user dismissed the floating upload control (panel + bubble). */
export const UPLOAD_FAB_DISMISSED_STORAGE_KEY = "drplay.uploadFab.dismissed";
/** The button is a 48px circle (w-12 h-12). */
export const UPLOAD_FAB_SIZE_PX = 48;
/** Minimum gap to the content-area edges, matching the download FAB. */
export const UPLOAD_FAB_MARGIN_PX = DOWNLOAD_FAB_MARGIN_PX;
export const DEFAULT_UPLOAD_FAB_CORNER: UploadFabCorner = "bottom-left";

const VALID_UPLOAD_FAB_CORNERS: ReadonlySet<string> = new Set<UploadFabCorner>([
  "bottom-left",
  "bottom-right",
]);

function isUploadFabCorner(value: unknown): value is UploadFabCorner {
  return typeof value === "string" && VALID_UPLOAD_FAB_CORNERS.has(value);
}

function isUploadFabBehavior(value: unknown): value is UploadFabBehavior {
  return (
    typeof value === "string" &&
    (UPLOAD_FAB_BEHAVIORS as readonly string[]).includes(value)
  );
}

function describeStorageError(error: unknown): string {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return `${error.name}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return "UnknownError";
}

/** Read the persisted corner; any failure falls back to bottom-left. */
export function loadUploadFabCorner(): UploadFabCorner {
  try {
    const raw = localStorage.getItem(UPLOAD_FAB_STORAGE_KEY);
    if (raw === null) return DEFAULT_UPLOAD_FAB_CORNER;
    if (isUploadFabCorner(raw)) return raw;
    console.warn("[uploadFabPosition] invalid stored corner; using default", {
      key: UPLOAD_FAB_STORAGE_KEY,
      reason: "invalid-value",
    });
    return DEFAULT_UPLOAD_FAB_CORNER;
  } catch (error) {
    // SecurityError (blocked storage) / unavailable localStorage getter.
    console.warn(
      "[uploadFabPosition] failed to read stored corner; using default",
      {
        key: UPLOAD_FAB_STORAGE_KEY,
        reason: describeStorageError(error),
      },
    );
    return DEFAULT_UPLOAD_FAB_CORNER;
  }
}

/** Persist the chosen corner; storage failures never escape a drag handler. */
export function saveUploadFabCorner(corner: UploadFabCorner): void {
  try {
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, corner);
  } catch (error) {
    // SecurityError (blocked storage) / QuotaExceededError: the in-memory
    // corner still works for this session, next launch falls back to default.
    console.warn("[uploadFabPosition] failed to save corner", {
      key: UPLOAD_FAB_STORAGE_KEY,
      reason: describeStorageError(error),
    });
  }
}

/** Read the persisted FAB behaviour; failures degrade to free drag. */
export function loadUploadFabBehavior(): UploadFabBehavior {
  try {
    const raw = localStorage.getItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY);
    if (raw === null) return DEFAULT_UPLOAD_FAB_BEHAVIOR;
    if (isUploadFabBehavior(raw)) return raw;
    console.warn(
      "[uploadFabPosition] invalid stored FAB behavior; using default",
      {
        key: UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
        reason: "invalid-value",
      },
    );
    return DEFAULT_UPLOAD_FAB_BEHAVIOR;
  } catch (error) {
    console.warn(
      "[uploadFabPosition] failed to read stored FAB behavior; using default",
      {
        key: UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
        reason: describeStorageError(error),
      },
    );
    return DEFAULT_UPLOAD_FAB_BEHAVIOR;
  }
}

/** Persist the chosen FAB behaviour; storage failures keep the in-memory value. */
export function saveUploadFabBehavior(behavior: UploadFabBehavior): void {
  const next = isUploadFabBehavior(behavior)
    ? behavior
    : DEFAULT_UPLOAD_FAB_BEHAVIOR;
  try {
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, next);
  } catch (error) {
    console.warn("[uploadFabPosition] failed to save FAB behavior", {
      key: UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
      reason: describeStorageError(error),
    });
  }
}

/**
 * The corner the FAB is anchored to for a given behaviour. Fixed modes pin to
 * their side's bottom corner (the position model only has bottom corners); the
 * remembered corner stays untouched for free drag.
 */
export function effectiveUploadFabCorner(
  behavior: UploadFabBehavior,
  corner: UploadFabCorner,
): UploadFabCorner {
  if (behavior === "fixed-left") return "bottom-left";
  if (behavior === "fixed-right") return "bottom-right";
  return corner;
}

/** Top-left position of the upload FAB anchored to one bottom corner. */
export function uploadFabCornerPosition(
  corner: UploadFabCorner,
  containerWidth: number,
  containerHeight: number,
  size: number = UPLOAD_FAB_SIZE_PX,
  margin: number = UPLOAD_FAB_MARGIN_PX,
): FabPosition {
  const x = corner === "bottom-right" ? containerWidth - size : margin;
  return clampFabPosition(
    x,
    containerHeight - size,
    containerWidth,
    containerHeight,
    size,
    margin,
  );
}

/**
 * True while the user has hidden the floating upload button via the panel
 * footer ("Hide FAB"; formerly the footer close). Panel close/Escape never
 * touches this flag.
 */
export function loadUploadFabDismissed(): boolean {
  try {
    const raw = localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY);
    if (raw === null) return false;
    if (raw === "1") return true;
    console.warn("[uploadFabPosition] invalid stored dismissal; showing", {
      key: UPLOAD_FAB_DISMISSED_STORAGE_KEY,
      reason: "invalid-value",
    });
    return false;
  } catch (error) {
    console.warn(
      "[uploadFabPosition] failed to read stored dismissal; showing",
      {
        key: UPLOAD_FAB_DISMISSED_STORAGE_KEY,
        reason: describeStorageError(error),
      },
    );
    return false;
  }
}

/** Persist dismissal; removing the key means "visible" (the default). */
export function saveUploadFabDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      localStorage.setItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY, "1");
    } else {
      localStorage.removeItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY);
    }
  } catch (error) {
    console.warn("[uploadFabPosition] failed to save dismissal", {
      key: UPLOAD_FAB_DISMISSED_STORAGE_KEY,
      reason: describeStorageError(error),
    });
  }
}

/**
 * Where the popover anchors relative to the bubble: the corner side keeps
 * the popover on screen and the vertical edge always grows upward toward the
 * screen centre.
 */
export interface UploadPanelAnchor {
  horizontal: "left" | "right";
  vertical: "bottom";
}

export function uploadPanelAnchor(corner: UploadFabCorner): UploadPanelAnchor {
  return {
    horizontal: corner === "bottom-right" ? "right" : "left",
    vertical: "bottom",
  };
}

/**
 * Snap a free drop position to the nearest bottom corner. The horizontal
 * center of the (clamped) button compared with the content area's midpoint
 * decides left vs right; the vertical axis always lands on the bottom edge.
 */
export function snapUploadFabCorner(
  position: FabPosition,
  containerWidth: number,
  containerHeight: number,
  size: number = UPLOAD_FAB_SIZE_PX,
  margin: number = UPLOAD_FAB_MARGIN_PX,
): UploadFabSnapResult {
  const clamped = clampFabPosition(
    position.x,
    position.y,
    containerWidth,
    containerHeight,
    size,
    margin,
  );
  const centerX = clamped.x + size / 2;
  const distanceToLeft = centerX;
  const distanceToRight = containerWidth - centerX;
  const corner: UploadFabCorner =
    distanceToRight < distanceToLeft ? "bottom-right" : "bottom-left";
  return {
    corner,
    position: uploadFabCornerPosition(
      corner,
      containerWidth,
      containerHeight,
      size,
      margin,
    ),
  };
}
