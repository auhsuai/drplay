// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
// The overlay is pointer-events-none: it must never eat a click or a drop.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { enqueueUploads } from "../../utils/uploadQueue";
import { toUploadFileInputs } from "../../utils/uploadPicker";
import { showErrorToast } from "../../utils/simpleToast";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";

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

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => ({ currentFolderId: "FOLDER-1" }) },
}));

vi.mock("../../utils/uploadPicker", () => ({
  toUploadFileInputs: vi.fn(),
}));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        if (typeof acc !== "object" || acc === null) return key;
        acc = (acc as Record<string, unknown>)[part];
      }
      return typeof acc === "string" ? acc : key;
    },
  }),
}));

const input = (filePath: string) => ({
  filePath,
  fileName: filePath.split("\\").pop() ?? filePath,
  mimeType: "audio/mpeg",
  totalSize: 1024,
});

function dragEvent(
  type: "enter" | "over" | "leave" | "drop",
  paths: string[] = [],
): { payload: unknown } {
  return { payload: { type, position: { x: 40, y: 40 }, paths } };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  tauri.handler = null;
  tauri.registered = 0;
  tauri.unlisten.mockClear();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(showErrorToast).mockClear();
  vi.mocked(toUploadFileInputs).mockReset();
  vi.mocked(toUploadFileInputs).mockImplementation((paths) =>
    Promise.resolve({ files: paths.map(input), rejection: null }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("UploadDropZone", () => {
  it("shows the overlay while a drag is over the window and hides it on leave", async () => {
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

  it("enqueues the dropped paths into the folder that is open", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(
        dragEvent("drop", ["C:\\music\\a.mp3", "C:\\music\\b.flac"]),
      );
    });
    await flush();

    expect(toUploadFileInputs).toHaveBeenCalledWith([
      "C:\\music\\a.mp3",
      "C:\\music\\b.flac",
    ]);
    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3"), input("C:\\music\\b.flac")],
      "FOLDER-1",
    );
    // The overlay is gone the moment the drop lands.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("uploads into a hovered folder card instead of the open folder", async () => {
    const card = document.createElement("div");
    card.setAttribute("data-folder-id", "FOLDER-9");
    const child = document.createElement("span");
    card.appendChild(child);
    document.body.appendChild(card);
    Object.defineProperty(document, "elementFromPoint", {
      value: () => child,
      configurable: true,
    });

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3")],
      "FOLDER-9",
    );
    card.remove();
  });

  it("toasts and queues nothing when every dropped path is unusable", async () => {
    vi.mocked(toUploadFileInputs).mockResolvedValue({
      files: [],
      rejection: { code: "io", message: "io: unreadable" },
    });
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\gone.mp3"]));
    });
    await flush();

    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.io);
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
