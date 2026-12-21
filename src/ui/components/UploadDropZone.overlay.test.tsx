// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { enqueueUploads } from "../../utils/uploadQueue";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";
import type { RootFolder } from "../../utils/rootFolders";
import { FOLDER_PATH, mountDropHost, mountDropRegion, dragEvent, flush, setupUploadDropZoneTest, cleanupUploadDropZoneTest } from "./UploadDropZone.testUtils";

let dropHost: HTMLDivElement | null = null;
let dropRegion: HTMLDivElement | null = null;

const tauri = vi.hoisted(() => ({
  /** The listener the component registered; null until its effect ran. */
  handler: null as ((event: { payload: unknown }) => void) | null,
  unlisten: vi.fn(),
  registered: 0,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: unknown }) => void) => {
      tauri.handler = handler;
      tauri.registered += 1;
      return Promise.resolve(tauri.unlisten);
    },
  }),
}));

const storeState = vi.hoisted(() => ({
  currentFolderId: "FOLDER-1",
  rootFolders: [] as RootFolder[],
  folderHistory: [] as { id: string; name: string }[],
}));

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => storeState },
}));

vi.mock("../../utils/uploadPicker", () => ({
  toUploadFileInputs: vi.fn(),
  probeUploadPath: vi.fn(),
}));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../utils/uploadFolderBatch", () => ({
  startFolderUpload: vi.fn(),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

/** Plural-aware English lookup: several upload sentences exist only as
 *  `_one`/`_other`, and a dumb `t` would return the raw key instead of the
 *  sentence the user reads. */
function translate(key: string, options?: Record<string, unknown>): string {
  const lookup = (path: string): unknown => {
    let acc: unknown = en;
    for (const part of path.split(".")) {
      if (typeof acc !== "object" || acc === null) return undefined;
      acc = (acc as Record<string, unknown>)[part];
    }
    return acc;
  };
  const count = options?.count;
  let value = lookup(key);
  if (typeof value !== "string" && typeof count === "number") {
    value = lookup(`${key}${count === 1 ? "_one" : "_other"}`);
  }
  if (typeof value !== "string") return key;
  return value.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const option = options?.[name];
    return typeof option === "string" || typeof option === "number"
      ? String(option)
      : "";
  });
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate }),
}));

beforeEach(() => {
  dropHost = mountDropHost();
  dropRegion = mountDropRegion(dropHost);
  setupUploadDropZoneTest({ storeState, tauri });
});

afterEach(() => {
  cleanupUploadDropZoneTest();
  dropHost?.remove();
  dropHost = null;
  dropRegion = null;
});

describe("UploadDropZone", () => {
  it("shows the overlay while a drag is over the file list and hides it on leave", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });
    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.className).toContain("pointer-events-none");

    act(() => {
      tauri.handler?.(dragEvent("leave"));
    });
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("draws the outline as a CSS overlay inside the non-scrolling frame", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    const overlay = screen.getByTestId("upload-drop-overlay");
    // Portalled INTO the frame that never scrolls. Left/right/bottom are CSS
    // edges of that frame; only `top` is a number, so scrolling the list cannot
    // move any edge.
    expect(dropHost.contains(overlay)).toBe(true);
    expect(overlay.className).not.toContain("inset-0");
    expect(overlay.className).toContain("absolute");
    expect(overlay.className).toContain("bottom-0");
    expect(overlay.className).toContain("left-0");
    expect(overlay.className).toContain("right-0");
    expect(overlay.className).toContain("pointer-events-none");
    // Same corner radius as the list rows it surrounds.
    expect(overlay.className).toContain("rounded-xl");
    expect(overlay.className).toContain("border-dashed");
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    // Border-only feedback: the old central hint box (icon + drop hint) is gone,
    // so the box has no children and no text in either mode.
    expect(overlay.textContent).toBe("");
    expect(overlay.children.length).toBe(0);
    expect(overlay.style.left).toBe("");
    expect(overlay.style.width).toBe("");
    expect(overlay.style.height).toBe("");
  });

  it("starts at the bottom of the header block, not at the top of the content", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    dropRegion?.remove();
    dropRegion = mountDropRegion(dropHost, 96);

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    // The list's in-flow offsetTop IS the header block's height.
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("96px");
  });

  it("never reads the region's on-screen rect, so scrolling cannot move it", async () => {
    if (!dropRegion) throw new Error("drop region was not mounted");
    const rectSpy = vi
      .spyOn(dropRegion, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, -1200, 800, 3000));

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("40px");
    // The drifting edge was caused by this rect (`top` already minus scrollTop).
    expect(rectSpy).not.toHaveBeenCalled();
  });

  it("draws nothing when the frame has no list inside it", async () => {
    dropRegion?.remove();
    dropRegion = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    // No header band to start below and no list to drop on: no target at all.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a drop when the frame has no list inside it", async () => {
    dropRegion?.remove();
    dropRegion = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(probeUploadPath).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("draws nothing when the view has no drop host (Home / Liked / Settings)", async () => {
    dropHost?.remove();
    dropHost = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    // No target on screen: no dashed border over a content area that has no list.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a drop when the view has no drop host", async () => {
    dropHost?.remove();
    dropHost = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3", FOLDER_PATH]));
    });
    await flush();

    // No visible destination: nothing is probed, queued or scanned.
    expect(probeUploadPath).not.toHaveBeenCalled();
    expect(toUploadFileInputs).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(startFolderUpload).not.toHaveBeenCalled();
  });

  it("releases the Tauri listener on unmount", async () => {
    const view = render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    view.unmount();

    expect(tauri.unlisten).toHaveBeenCalledTimes(1);
  });

  it("registers no listener while signed out", async () => {
    render(<UploadDropZone token={null} />);
    await flush();
    expect(tauri.registered).toBe(0);
    expect(tauri.handler).toBeNull();
  });
});
