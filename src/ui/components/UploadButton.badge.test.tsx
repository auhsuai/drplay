// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { UploadButton } from "./UploadButton";
import {
  cleanupUploadButtonMocks,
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
