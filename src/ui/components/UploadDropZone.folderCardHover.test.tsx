// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";
import type { RootFolder } from "../../utils/rootFolders";
import { HOST_RECT, CARD_RECT, mountDropHost, mountDropRegion, dragEvent, flush, frameCount, flushFrame, mountFolderCard, hitTestReturns, setupUploadDropZoneTest, cleanupUploadDropZoneTest } from "./UploadDropZone.testUtils";

let dropHost: HTMLDivElement | null = null;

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
  mountDropRegion(dropHost);
  setupUploadDropZoneTest({ storeState, tauri });
});

afterEach(() => {
  cleanupUploadDropZoneTest();
  dropHost?.remove();
  dropHost = null;
});

describe("UploadDropZone folder-card hover", () => {
  /** Renders the component and aims the next frames at `element`. */
  async function mountWithHitTest(element: Element | null): Promise<void> {
    hitTestReturns(element);
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });
  }


  it("draws the border exactly around the hovered folder card", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    const outline = screen.getByTestId("upload-drop-folder-outline");
    // Card rect translated into the host's box: 140-100 and 130-50.
    expect(outline.style.left).toBe("40px");
    expect(outline.style.top).toBe("80px");
    expect(outline.style.width).toBe("700px");
    expect(outline.style.height).toBe("64px");
    expect(outline.className).toContain("pointer-events-none");
    expect(outline.className).toContain("absolute");
    expect(outline.getAttribute("aria-hidden")).toBe("true");
    // Border only: no hint box, icon or text inside it.
    expect(outline.textContent).toBe("");
    expect(outline.children.length).toBe(0);
    // It replaces the full-area border while a card is hovered.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    // Same portal target as the full-area border.
    expect(dropHost.contains(outline)).toBe(true);
  });

  it("falls back to the whole drop area once the cursor leaves the card", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    // The cursor is now in the gap between two cards.
    hitTestReturns(null);
    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 400, y: 400 }));
    });
    flushFrame();

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.style.top).toBe("40px");
    // The full-area border is border-only too.
    expect(overlay.textContent).toBe("");
    expect(overlay.children.length).toBe(0);
  });

  it("clears the card border when the drop lands", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    act(() => {
      tauri.handler?.(dragEvent("drop"));
    });
    await flush();

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    // A drop ends the drag: nothing is left to draw and no frame is pending.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    expect(frameCount()).toBe(0);
  });

  it("clears the card border when the drag leaves the window", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    act(() => {
      tauri.handler?.(dragEvent("leave"));
    });

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    expect(frameCount()).toBe(0);
  });

  it("probes and measures once for several over events in one frame", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    const hostRectSpy = vi
      .spyOn(dropHost, "getBoundingClientRect")
      .mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
      tauri.handler?.(dragEvent("over", [], { x: 210, y: 170 }));
      tauri.handler?.(dragEvent("over", [], { x: 220, y: 180 }));
    });

    // Nothing is measured while the frame is still open: only the last pointer
    // survives, so a fast drag cannot trigger one measurement per pixel.
    expect(frameCount()).toBe(1);
    expect(cardRectSpy).not.toHaveBeenCalled();
    expect(hostRectSpy).not.toHaveBeenCalled();

    flushFrame();

    expect(cardRectSpy).toHaveBeenCalledTimes(1);
    expect(hostRectSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "80px",
    );
  });

  it("keeps the settled border for an unchanged hover", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    const settled = screen.getByTestId("upload-drop-folder-outline");
    const measuredBefore = cardRectSpy.mock.calls.length;

    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 205, y: 165 }));
    });
    flushFrame();

    // The rect is re-read (a scroll between two events must be visible)...
    expect(cardRectSpy.mock.calls.length).toBe(measuredBefore + 1);
    // ...but identical numbers keep the previous state object, so the node the
    // user sees is the same one: no re-render per pixel.
    expect(screen.getByTestId("upload-drop-folder-outline")).toBe(settled);
  });

  it("re-measures the card so a scrolled list gets the corrected box", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "80px",
    );

    // The list scrolled by 40px under a still cursor: the card's live rect moved.
    cardRectSpy.mockReturnValue(new DOMRect(140, 90, 700, 64));
    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "40px",
    );
  });
});
