// @vitest-environment jsdom
// UploadSurfaces owns the two upload surfaces that survive a folder change: the
// bubble and the panel. P9 added the "failed but no longer active" case (a
// closed panel with only failed rows left had NO way back) and the
// menu -> panel request, which is a one-line event instead of a prop threaded
// through the listing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { TFunction } from "i18next";
import type { UploadJob } from "../../../../utils/uploadQueue";
import {
  dismissActiveBatch,
  resetUploadConflictCoordinatorForTests,
  submitUploadConflictBatch,
} from "../../../../utils/uploadConflictCoordinator";
import {
  requestUploadPanel,
  resetUploadPanelRequestForTests,
} from "../../../../utils/uploadPanelRequest";
import { UploadSurfaces } from "./UploadSurfaces";

vi.mock("../../../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

/** The panel and the bubble only need `t` to return a string; the copy itself is
 *  covered by the locale parity test. */
const t = ((key: string) => key) as unknown as TFunction;

const store = vi.hoisted(() => ({
  jobs: [] as UploadJob[],
  activeCount: 0,
  aggregateBytesPerSec: 0,
}));

vi.mock("../../../../hooks/useUploads", () => ({
  useUploads: () => ({
    jobs: store.jobs,
    activeCount: store.activeCount,
    aggregateBytesPerSec: store.aggregateBytesPerSec,
  }),
}));

vi.mock("../UploadPanel", () => ({
  UploadPanel: ({
    open,
    jobs,
    onClose,
  }: {
    open: boolean;
    jobs: UploadJob[];
    onClose: () => void;
  }) =>
    open ? (
      <div data-testid="upload-panel-open">
        <button
          type="button"
          data-testid="upload-panel-close-mock"
          onClick={onClose}
        />
        {jobs.map((item) => (
          <span key={item.id} data-testid={`history-${item.id}`}>
            {item.status}
          </span>
        ))}
      </div>
    ) : null,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function job(over: Partial<UploadJob>): UploadJob {
  return {
    id: "job-1",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 1000,
    status: "uploading",
    uploaded: 250,
    total: 1000,
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

beforeEach(() => {
  store.jobs = [];
  store.activeCount = 0;
  store.aggregateBytesPerSec = 0;
  resetUploadPanelRequestForTests();
  resetUploadConflictCoordinatorForTests();
});

afterEach(() => {
  cleanup();
  resetUploadPanelRequestForTests();
  resetUploadConflictCoordinatorForTests();
});

describe("UploadSurfaces", () => {
  it("hides the bubble when the queue is empty", () => {
    render(<UploadSurfaces t={t} />);
    expect(screen.queryByTestId("upload-fab")).toBeNull();
  });

  it("shows the bubble while something uploads", () => {
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);

    expect(screen.getByTestId("upload-fab")).toBeTruthy();
    expect(screen.getByTestId("upload-fab").textContent).toContain("1");
  });

  it("shows the bubble when only failed rows are left (the way back to retry)", () => {
    store.jobs = [job({ id: "bad", status: "failed" })];
    store.activeCount = 0;
    render(<UploadSurfaces t={t} />);

    expect(screen.getByTestId("upload-fab")).toBeTruthy();
    expect(screen.getByTestId("upload-fab").textContent).toContain("1");
  });

  it("opens the panel when the header menu asks for it", () => {
    render(<UploadSurfaces t={t} />);
    expect(screen.queryByTestId("upload-panel-open")).toBeNull();

    act(() => {
      requestUploadPanel();
    });

    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    // The bubble gives way to the panel it just opened.
    expect(screen.queryByTestId("upload-fab")).toBeNull();
  });

  it("opens the panel from the bubble", () => {
    store.jobs = [job({ id: "bad", status: "failed" })];
    render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });

    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
  });

  it("keeps the bubble after a completed upload so the history stays reachable", () => {
    store.jobs = [
      job({ id: "done", status: "succeeded", uploaded: 1000 }),
      job({ id: "done2", status: "succeeded", uploaded: 1000 }),
    ];
    store.activeCount = 0;
    render(<UploadSurfaces t={t} />);

    expect(screen.getByTestId("upload-fab")).toBeTruthy();
  });

  it("reopens the panel with the finished history after it was closed", () => {
    store.jobs = [
      job({ id: "done", status: "succeeded", uploaded: 1000 }),
      job({ id: "bad", status: "failed" }),
    ];
    store.activeCount = 0;
    render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("history-done").textContent).toBe("succeeded");
    expect(screen.getByTestId("history-bad").textContent).toBe("failed");

    act(() => {
      screen.getByTestId("upload-panel-close-mock").click();
    });
    expect(screen.queryByTestId("upload-panel-open")).toBeNull();
    // Switching the panel off must not lose the finished rows or their entry.
    expect(screen.getByTestId("upload-fab")).toBeTruthy();

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    expect(screen.getByTestId("history-done").textContent).toBe("succeeded");
    expect(screen.getByTestId("history-bad").textContent).toBe("failed");
  });

  it("hides the bubble once every finished job has been cleared", () => {
    store.jobs = [job({ id: "done", status: "succeeded", uploaded: 1000 })];
    store.activeCount = 0;
    const { rerender } = render(<UploadSurfaces t={t} />);
    expect(screen.getByTestId("upload-fab")).toBeTruthy();

    // Clear completed leaves nothing in the queue: now the bubble goes away.
    store.jobs = [];
    rerender(<UploadSurfaces t={t} />);

    expect(screen.queryByTestId("upload-fab")).toBeNull();
  });

  it("keeps skipped history reachable from the bubble without an attention badge", () => {
    store.jobs = [job({ id: "dup", status: "skipped", uploaded: 0 })];
    store.activeCount = 0;
    render(<UploadSurfaces t={t} />);

    const fab = screen.getByTestId("upload-fab");
    expect(fab.querySelector("span")).toBeNull();

    act(() => {
      fab.click();
    });

    expect(screen.getByTestId("history-dup").textContent).toBe("skipped");
  });

  it("renders no upload surface when uploads are not allowed in this folder", () => {
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} canUpload={false} />);
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    act(() => {
      requestUploadPanel();
    });
    expect(screen.queryByTestId("upload-panel-open")).toBeNull();
  });

  it("shows Telegram copy jobs in the transfer panel even when uploads are disabled", () => {
    store.jobs = [
      job({
        id: "copy-1",
        status: "uploading",
        kind: "telegramCopy",
        copy: { peerId: "-1001", messageId: 7, accountId: "g@example.com" },
      }),
    ];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} canUpload={false} />);
    expect(screen.getByTestId("upload-fab")).toBeTruthy();

    act(() => {
      requestUploadPanel();
    });
    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
  });

  it("mounts the conflict dialog host: nothing while idle, modal while a batch is active", () => {
    render(<UploadSurfaces t={t} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    act(() => {
      submitUploadConflictBatch("batch-1", [
        {
          uploadId: "u1",
          fileName: "a.mp3",
          existingName: "a.mp3",
          existingId: "drive-1",
          identical: false,
        },
      ]);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    act(() => {
      dismissActiveBatch();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
