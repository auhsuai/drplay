// @vitest-environment jsdom
// UploadButton: the header action next to "New Folder". It opens the native
// file picker, probes every picked path on disk (the queue needs the real
// size), maps it to the queue's input shape and enqueues the batch into the
// folder that is open.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { enqueueUploads } from "../../utils/uploadQueue";
import { showErrorToast } from "../../utils/simpleToast";
import { UploadButton } from "./UploadButton";
import en from "../../locales/en/translation.json";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: vi.fn() }));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => ({ currentFolderId: "FOLDER-1" }) },
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        if (typeof acc !== "object" || acc === null) return key;
        acc = (acc as Record<string, unknown>)[part];
      }
      if (typeof acc !== "string") return key;
      return acc.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
        const value = options?.[name];
        return typeof value === "string" || typeof value === "number"
          ? String(value)
          : "";
      });
    },
  }),
}));

const PATH_A = "C:\\music\\a.mp3";
const PATH_B = "C:\\music\\sub\\b.flac";

/** Sizes the fs plugin reports per path; a path absent from this map has no
 *  stat answer (missing file). A `null` size means the call rejects. */
let statSizes: Map<string, number | null>;

beforeEach(() => {
  statSizes = new Map([
    [PATH_A, 1024],
    [PATH_B, 2048],
  ]);
  vi.mocked(open).mockReset();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(showErrorToast).mockClear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((command: string, args?: InvokeArgs) => {
    if (command === "register_upload_path") return Promise.resolve(true);
    if (command === "plugin:fs|stat") {
      const requested = (args as { path?: unknown } | undefined)?.path;
      const path = typeof requested === "string" ? requested : "";
      const size = statSizes.get(path);
      if (size === null || size === undefined) {
        return Promise.reject(new Error("stat failed"));
      }
      return Promise.resolve({ isFile: true, size });
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  cleanup();
  vi.mocked(open).mockReset();
});

describe("UploadButton", () => {
  it("is icon-only and keeps an accessible name plus a hover tooltip", () => {
    render(<UploadButton />);

    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Add files",
    });
    // The visible label is gone on purpose (two labelled primary buttons in one
    // toolbar read as two competing actions).
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Add files");
    expect(button.getAttribute("title")).toBe("Add files");
  });

  it("opens the picker with multiple selection and file-only extensions", async () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(open)).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: true,
        directory: false,
        filters: expect.any(Array) as unknown,
      }),
    );
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("probes every picked file and enqueues them into the open folder", async () => {
    vi.mocked(open).mockResolvedValue([PATH_A, PATH_B]);
    render(<UploadButton />);

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => {
      expect(enqueueUploads).toHaveBeenCalledTimes(1);
    });
    expect(enqueueUploads).toHaveBeenCalledWith(
      [
        {
          filePath: PATH_A,
          fileName: "a.mp3",
          mimeType: "audio/mpeg",
          totalSize: 1024,
        },
        {
          filePath: PATH_B,
          fileName: "b.flac",
          mimeType: "audio/flac",
          totalSize: 2048,
        },
      ],
      "FOLDER-1",
    );
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("drops a file whose stat failed, still queues the rest and toasts", async () => {
    statSizes.set(PATH_A, null);
    vi.mocked(open).mockResolvedValue([PATH_A, PATH_B]);
    render(<UploadButton />);

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => {
      expect(enqueueUploads).toHaveBeenCalledTimes(1);
    });
    const [files] = vi.mocked(enqueueUploads).mock.calls[0] ?? [];
    expect(files).toHaveLength(1);
    expect(files?.[0]?.filePath).toBe(PATH_B);
    expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.io);
  });

  it("filters an empty file out before it ever reaches the queue", async () => {
    statSizes.set(PATH_A, 0);
    vi.mocked(open).mockResolvedValue([PATH_A]);
    render(<UploadButton />);

    fireEvent.click(screen.getByRole("button", { name: "Add files" }));

    await waitFor(() => {
      expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.empty_file);
    });
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("ignores a second click while the native dialog is still open", async () => {
    let resolveOpen: (value: string[] | null) => void = () => {};
    vi.mocked(open).mockImplementation(
      () =>
        new Promise<string[] | null>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    render(<UploadButton />);
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Add files",
    });

    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });
    expect(button.disabled).toBe(true);

    await act(async () => {
      resolveOpen(null);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
  });
});
