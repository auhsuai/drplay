// @vitest-environment jsdom
// UploadButton: the split header action next to "New Folder".
//
// Left half = the picker the button always opened (one click, unchanged).
// Right half = a menu with the two real upload actions. The two halves are two
// separate `<button>`s on purpose: a single button branching on the click
// coordinates is neither keyboard-reachable nor two hit targets.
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
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { showErrorToast } from "../../utils/simpleToast";
import { UploadButton } from "./UploadButton";
import en from "../../locales/en/translation.json";

const { counts } = vi.hoisted(() => ({
  counts: { activeCount: 0, failedCount: 0 },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: vi.fn() }));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../hooks/useUploadCounts", () => ({
  useUploadCounts: () => ({
    activeCount: counts.activeCount,
    failedCount: counts.failedCount,
  }),
}));

vi.mock("../../utils/uploadPanelRequest", () => ({
  requestUploadPanel: vi.fn(),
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

function counts_set(active: number, failed: number): void {
  counts.activeCount = active;
  counts.failedCount = failed;
}

function pickerButton(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-button");
}

function menuTrigger(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-menu-trigger");
}

beforeEach(() => {
  counts_set(0, 0);
  statSizes = new Map([
    [PATH_A, 1024],
    [PATH_B, 2048],
  ]);
  vi.mocked(open).mockReset();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(requestUploadPanel).mockClear();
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

describe("UploadButton — picker half", () => {
  it("keeps an accessible name plus a hover tooltip on the icon-only half", () => {
    render(<UploadButton />);

    const button = pickerButton();
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Add files");
    expect(button.getAttribute("title")).toBe("Add files");
  });

  it("opens the picker with multiple selection and file-only extensions", async () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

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
    // One click on the picker must never open the menu as a side effect.
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("probes every picked file and enqueues them into the open folder", async () => {
    vi.mocked(open).mockResolvedValue([PATH_A, PATH_B]);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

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

    fireEvent.click(pickerButton());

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

    fireEvent.click(pickerButton());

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
    const button = pickerButton();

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

describe("UploadButton — menu half", () => {
  it("is two separate buttons sharing one pill, each with its own label", () => {
    render(<UploadButton />);

    expect(pickerButton().getAttribute("aria-label")).toBe("Add files");
    expect(menuTrigger().getAttribute("aria-label")).toBe(
      "Open upload options",
    );
    expect(menuTrigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(menuTrigger().getAttribute("aria-expanded")).toBe("false");
    // Different elements: the arrow is NOT a branch inside the picker button.
    expect(pickerButton()).not.toBe(menuTrigger());
  });

  it("opens the menu from the arrow without opening the picker", () => {
    render(<UploadButton />);

    fireEvent.click(menuTrigger());

    expect(screen.getByRole("menu")).toBeTruthy();
    expect(menuTrigger().getAttribute("aria-expanded")).toBe("true");
    expect(vi.mocked(open)).not.toHaveBeenCalled();
  });

  it("lists exactly the two real actions, separated, with no folder upload", () => {
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Upload files");
    expect(items[1]?.textContent).toContain("View upload progress");
    expect(screen.getByRole("separator")).toBeTruthy();
    expect(screen.queryByText(/folder/i)).toBeNull();
  });

  it("opens the picker from the menu item and closes the menu", () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    fireEvent.click(screen.getByRole("menuitem", { name: /Upload files/ }));

    expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("asks for the panel from the progress item and closes the menu", () => {
    counts_set(2, 1);
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    const progress = screen.getByRole("menuitem", {
      name: /View upload progress/,
    });
    // The counts ride along as plain text, so the row is not colour-only.
    expect(progress.textContent).toContain("2 uploading");
    expect(progress.textContent).toContain("1 failed");

    fireEvent.click(progress);

    expect(vi.mocked(requestUploadPanel)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape and on a click outside", () => {
    render(<UploadButton />);

    fireEvent.click(menuTrigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(menuTrigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("UploadButton — always-on badge", () => {
  it("renders no badge with an empty queue", () => {
    render(<UploadButton />);

    expect(screen.queryByTestId("upload-badge")).toBeNull();
    expect(pickerButton().getAttribute("aria-label")).toBe("Add files");
  });

  it("shows the number of active jobs and says so in the accessible name", () => {
    counts_set(2, 0);
    render(<UploadButton />);

    const badge = screen.getByTestId("upload-badge");
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(pickerButton().getAttribute("aria-label")).toBe(
      "Upload files — 2 uploading, 0 failed",
    );
  });

  it("counts active and failed together and announces both", () => {
    counts_set(1, 1);
    render(<UploadButton />);

    expect(screen.getByTestId("upload-badge").textContent).toBe("2");
    const label = pickerButton().getAttribute("aria-label") ?? "";
    expect(label).toContain("1 uploading");
    expect(label).toContain("1 failed");
  });

  it("only turns red when failures are all that is left", () => {
    counts_set(0, 1);
    render(<UploadButton />);
    expect(screen.getByTestId("upload-badge").className).toContain(
      "bg-red-600",
    );

    cleanup();
    counts_set(1, 1);
    render(<UploadButton />);
    expect(screen.getByTestId("upload-badge").className).not.toContain(
      "bg-red-600",
    );
  });

  it("updates when the counts change (no byte-level re-render involved)", () => {
    const { rerender } = render(<UploadButton />);
    expect(screen.queryByTestId("upload-badge")).toBeNull();

    counts_set(3, 0);
    rerender(<UploadButton />);

    expect(screen.getByTestId("upload-badge").textContent).toBe("3");
    expect(pickerButton().getAttribute("aria-label")).toContain("3 uploading");
  });
});
