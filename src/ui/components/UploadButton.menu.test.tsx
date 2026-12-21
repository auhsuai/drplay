// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { open } from "@tauri-apps/plugin-dialog";
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { UploadButton } from "./UploadButton";
import {
  cleanupUploadButtonMocks,
  menuTrigger,
  pickerButton,
  setupUploadButtonMocks,
} from "./UploadButton.testUtils";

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

vi.mock("../../utils/uploadFolderBatch", () => ({
  startFolderUpload: vi.fn(),
}));

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => ({ currentFolderId: "FOLDER-1" }) },
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("react-i18next", async () => {
  const { translate } = await import("./UploadButton.testUtils");
  return {
    useTranslation: () => ({ t: translate }),
  };
});

function counts_set(active: number, failed: number): void {
  counts.activeCount = active;
  counts.failedCount = failed;
}

beforeEach(() => {
  counts_set(0, 0);
  setupUploadButtonMocks();
});

afterEach(() => {
  cleanup();
  cleanupUploadButtonMocks();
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

  it("lists the two upload actions above the separator, then the status row", () => {
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain("Upload files");
    expect(items[1]?.textContent).toContain("Upload folder");
    expect(items[2]?.textContent).toContain("View upload progress");
    expect(screen.getByRole("separator")).toBeTruthy();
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
