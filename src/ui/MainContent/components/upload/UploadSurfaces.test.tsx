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
import {
  UPLOAD_FAB_BEHAVIOR_STORAGE_KEY,
  UPLOAD_FAB_DISMISSED_STORAGE_KEY,
  UPLOAD_FAB_STORAGE_KEY,
} from "../../../../utils/uploadFabPosition";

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
    onHideFab,
    anchorCorner,
    centered,
    canHideFab = true,
  }: {
    open: boolean;
    jobs: UploadJob[];
    onClose: () => void;
    onHideFab: () => void;
    anchorCorner?: string;
    centered?: boolean;
    canHideFab?: boolean;
  }) =>
    open ? (
      <div
        data-testid="upload-panel-open"
        data-anchor={anchorCorner}
        data-centered={centered ? "true" : "false"}
      >
        <button
          type="button"
          data-testid="upload-panel-close-mock"
          onClick={onClose}
        />
        {canHideFab && (
          <button
            type="button"
            data-testid="upload-panel-hide-fab-mock"
            onClick={onHideFab}
          />
        )}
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
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  resetUploadPanelRequestForTests();
  resetUploadConflictCoordinatorForTests();
  localStorage.clear();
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

  it("offers the footer hide-FAB action when the panel is opened from the bubble", () => {
    store.jobs = [job({ id: "bad", status: "failed" })];
    render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });

    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-hide-fab-mock")).toBeTruthy();
  });

  it("hides the footer hide-FAB action when the panel is opened by a menu request", () => {
    store.jobs = [job({ id: "bad", status: "failed" })];
    render(<UploadSurfaces t={t} />);

    act(() => {
      requestUploadPanel();
    });

    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-hide-fab-mock")).toBeNull();
  });

  it("tracks the latest opener while the panel stays open and across reopens", () => {
    store.jobs = [job({ id: "bad", status: "failed" })];
    render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("upload-panel-hide-fab-mock")).toBeTruthy();

    // A menu request while the FAB-opened panel is still open is the latest opener.
    act(() => {
      requestUploadPanel();
    });
    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-hide-fab-mock")).toBeNull();

    // Closing and reopening from the bubble restores the hide action.
    act(() => {
      screen.getByTestId("upload-panel-close-mock").click();
    });
    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("upload-panel-hide-fab-mock")).toBeTruthy();

    // Closing and reopening through the menu hides it again.
    act(() => {
      screen.getByTestId("upload-panel-close-mock").click();
    });
    act(() => {
      requestUploadPanel();
    });
    expect(screen.getByTestId("upload-panel-open")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-hide-fab-mock")).toBeNull();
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

  it("header close closes the panel only and keeps the bubble visible", () => {
    store.jobs = [
      job({ id: "done", status: "succeeded", uploaded: 1000 }),
      job({ id: "bad", status: "failed" }),
    ];
    store.activeCount = 0;
    render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("upload-panel-open").dataset.centered).toBe(
      "false",
    );

    act(() => {
      screen.getByTestId("upload-panel-close-mock").click();
    });
    expect(screen.queryByTestId("upload-panel-open")).toBeNull();
    // Header close never hides the bubble or persists a dismissal.
    expect(screen.getByTestId("upload-fab")).toBeTruthy();
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBeNull();
    expect(store.jobs).toHaveLength(2);
  });

  it("footer hide hides the bubble and panel without losing jobs, and reopens centred via requestUploadPanel", () => {
    store.jobs = [
      job({ id: "done", status: "succeeded", uploaded: 1000 }),
      job({ id: "bad", status: "failed" }),
    ];
    store.activeCount = 0;
    const { rerender } = render(<UploadSurfaces t={t} />);

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("history-done").textContent).toBe("succeeded");
    expect(screen.getByTestId("history-bad").textContent).toBe("failed");

    act(() => {
      screen.getByTestId("upload-panel-hide-fab-mock").click();
    });
    expect(screen.queryByTestId("upload-panel-open")).toBeNull();
    // Hiding the FAB hides the bubble and remembers the hidden state.
    expect(screen.queryByTestId("upload-fab")).toBeNull();
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBe("1");
    // The queue still holds every row; hiding never cancels or clears them.
    expect(store.jobs).toHaveLength(2);

    // Existing way back: the upload menu's "View upload progress" request.
    act(() => {
      requestUploadPanel();
    });
    const reopened = screen.getByTestId("upload-panel-open");
    expect(reopened.dataset.centered).toBe("true");
    expect(screen.getByTestId("history-done").textContent).toBe("succeeded");
    expect(screen.getByTestId("history-bad").textContent).toBe("failed");
    // The panel opens centred because the FAB is still hidden.
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBe("1");

    // Closing the centred panel keeps the FAB hidden.
    act(() => {
      screen.getByTestId("upload-panel-close-mock").click();
    });
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    // A newly queued upload brings the bubble back and clears the hidden state.
    store.jobs = [
      ...store.jobs,
      job({ id: "new-run", status: "uploading", uploaded: 0 }),
    ];
    store.activeCount = 1;
    rerender(<UploadSurfaces t={t} />);
    expect(screen.getByTestId("upload-fab")).toBeTruthy();
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBeNull();

    act(() => {
      screen.getByTestId("upload-fab").click();
    });
    expect(screen.getByTestId("upload-panel-open").dataset.centered).toBe(
      "false",
    );
  });

  it("respects a persisted footer-hide on mount and opens the panel centred", () => {
    localStorage.setItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY, "1");
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    act(() => {
      requestUploadPanel();
    });
    const panel = screen.getByTestId("upload-panel-open");
    expect(panel.dataset.centered).toBe("true");
    expect(localStorage.getItem(UPLOAD_FAB_DISMISSED_STORAGE_KEY)).toBe("1");
  });

  it("renders no bubble and opens the panel centred when the setting is Hidden completely", () => {
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "hidden");
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    act(() => {
      requestUploadPanel();
    });
    expect(screen.getByTestId("upload-panel-open").dataset.centered).toBe(
      "true",
    );
    expect(screen.getByTestId("history-run").textContent).toBe("uploading");
  });

  it("anchors the bubble on the left in fixed-left mode and opens the panel anchored", () => {
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "fixed-left");
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, "bottom-right");
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);

    const fab = screen.getByTestId("upload-fab");
    expect(fab.style.left).toBe("16px");
    expect(fab.style.right).toBe("");
    act(() => {
      fab.click();
    });
    const panel = screen.getByTestId("upload-panel-open");
    expect(panel.dataset.anchor).toBe("bottom-left");
    expect(panel.dataset.centered).toBe("false");
  });

  it("anchors the bubble on the right in fixed-right mode and opens the panel anchored", () => {
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "fixed-right");
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, "bottom-left");
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);

    const fab = screen.getByTestId("upload-fab");
    expect(fab.style.right).toBe("16px");
    expect(fab.style.left).toBe("");
    act(() => {
      fab.click();
    });
    const panel = screen.getByTestId("upload-panel-open");
    expect(panel.dataset.anchor).toBe("bottom-right");
    expect(panel.dataset.centered).toBe("false");
  });

  it("makes the bubble available again when the setting leaves Hidden completely", () => {
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "hidden");
    store.jobs = [job({ id: "run", status: "uploading" })];
    store.activeCount = 1;
    const { unmount } = render(<UploadSurfaces t={t} />);
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    unmount();
    localStorage.setItem(UPLOAD_FAB_BEHAVIOR_STORAGE_KEY, "free");
    render(<UploadSurfaces t={t} />);
    expect(screen.getByTestId("upload-fab")).toBeTruthy();
  });

  it("passes the persisted corner and narrow-badge counts to the floating surfaces", () => {
    localStorage.setItem(UPLOAD_FAB_STORAGE_KEY, "bottom-right");
    store.jobs = [
      job({ id: "run", status: "uploading" }),
      job({ id: "bad", status: "failed" }),
      job({ id: "ok", status: "succeeded", uploaded: 1000 }),
    ];
    store.activeCount = 1;
    render(<UploadSurfaces t={t} />);

    const fab = screen.getByTestId("upload-fab");
    expect(fab.textContent).toContain("2");
    expect(fab.style.right).toBe("16px");
    expect(fab.style.left).toBe("");

    act(() => {
      fab.click();
    });
    expect(screen.getByTestId("upload-panel-open").dataset.anchor).toBe(
      "bottom-right",
    );
    expect(screen.getByTestId("upload-panel-open").dataset.centered).toBe(
      "false",
    );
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
