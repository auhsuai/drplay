// @vitest-environment jsdom
// UploadPanel mirrors DownloadPanel: one row per job, a live bar, per-job
// controls, and closing the panel NEVER stops the transfer (both FABs reopen
// it while the queue keeps draining).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { TFunction } from "i18next";
import { UploadPanel } from "./UploadPanel";
import {
  cancelJob,
  enqueueUploads,
  pauseJob,
  resumeJob,
  type UploadJob,
} from "../../../utils/uploadQueue";
import en from "../../../locales/en/translation.json";

vi.mock("../../../utils/uploadQueue", () => ({
  pauseJob: vi.fn(() => Promise.resolve(true)),
  resumeJob: vi.fn(() => Promise.resolve(true)),
  cancelJob: vi.fn(() => Promise.resolve(true)),
  enqueueUploads: vi.fn(() => []),
}));

// Resolve keys against the shipped English copy (same stub as
// DownloadPanel.test.tsx): asserting on real strings catches a wrong key.
const t = ((key: string, options?: Record<string, unknown>) => {
  const lookup = (k: string): unknown => {
    let acc: unknown = en;
    for (const part of k.split(".")) {
      if (typeof acc !== "object" || acc === null) return undefined;
      acc = (acc as Record<string, unknown>)[part];
    }
    return acc;
  };
  let template: unknown = lookup(key);
  if (typeof template !== "string" && typeof options?.count === "number") {
    template = lookup(`${key}_${options.count === 1 ? "one" : "other"}`);
  }
  if (typeof template !== "string") return key;
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const value = options?.[name];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : "";
  });
}) as unknown as TFunction;

function job(over: Partial<UploadJob>): UploadJob {
  return {
    id: "a",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 1000,
    status: "uploading",
    uploaded: 250,
    total: 1000,
    ...over,
  };
}

function renderPanel(over: Partial<Parameters<typeof UploadPanel>[0]> = {}) {
  const props = {
    open: true,
    onClose: vi.fn(),
    jobs: [] as UploadJob[],
    aggregateBytesPerSec: 0,
    t,
    ...over,
  };
  render(<UploadPanel {...props} />);
  return props;
}

beforeEach(() => {
  vi.mocked(pauseJob).mockClear();
  vi.mocked(resumeJob).mockClear();
  vi.mocked(cancelJob).mockClear();
  vi.mocked(enqueueUploads).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("UploadPanel", () => {
  it("renders the empty state when the queue has no job", () => {
    renderPanel();
    expect(screen.getByTestId("upload-panel-empty").textContent).toBe(
      en.upload.queue_empty,
    );
  });

  it("renders one row per job with its status", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed" }),
      ],
    });

    expect(screen.getByTestId("upload-job-run").dataset.status).toBe(
      "uploading",
    );
    expect(screen.getByTestId("upload-job-ok").dataset.status).toBe(
      "succeeded",
    );
    expect(screen.getByTestId("upload-job-bad").dataset.status).toBe("failed");
    expect(screen.getByTestId("upload-panel-count").textContent).toContain(
      `1 ${en.upload.of} 3`,
    );
  });

  it("shows the sent/total bytes and a 50% progressbar for a running job", () => {
    renderPanel({ jobs: [job({ id: "run", uploaded: 500, total: 1000 })] });

    const bar = screen.getByTestId("upload-job-run-progress");
    expect(bar.getAttribute("role")).toBe("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    const row = screen.getByTestId("upload-job-run");
    expect(within(row).getByText("50%")).toBeTruthy();
    expect(within(row).getByText("500 B / 1000 B")).toBeTruthy();
  });

  it("shows the localized message for a failed job and retries it", () => {
    const failed = job({
      id: "bad",
      status: "failed",
      uploaded: 0,
      error: { code: "network", message: "network: dropped" },
    });
    renderPanel({ jobs: [failed] });

    expect(screen.getByTestId("upload-job-bad-error").textContent).toBe(
      en.upload.errors.network,
    );

    fireEvent.click(screen.getByTestId("upload-job-bad-retry"));

    // Retry re-queues the SAME file, handing the Drive id back so a second
    // creation cannot happen.
    expect(enqueueUploads).toHaveBeenCalledWith(
      [
        {
          filePath: failed.filePath,
          fileName: failed.fileName,
          mimeType: failed.mimeType,
          totalSize: failed.totalSize,
          clientGeneratedId: undefined,
        },
      ],
      "FOLDER-1",
    );
  });

  it("pauses a running job, resumes a paused one and cancels the rest", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
      ],
    });

    fireEvent.click(screen.getByTestId("upload-job-run-pause"));
    expect(pauseJob).toHaveBeenCalledWith("run");

    fireEvent.click(screen.getByTestId("upload-job-hold-resume"));
    expect(resumeJob).toHaveBeenCalledWith("hold");

    fireEvent.click(screen.getByTestId("upload-job-wait-cancel"));
    expect(cancelJob).toHaveBeenCalledWith("wait");

    // The running row offers pause + cancel, never resume.
    expect(screen.queryByTestId("upload-job-run-resume")).toBeNull();
  });

  it("shows a check instead of controls for a finished job", () => {
    renderPanel({ jobs: [job({ id: "ok", status: "succeeded" })] });

    const row = screen.getByTestId("upload-job-ok");
    expect(within(row).getByTestId("upload-job-ok-done")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-ok-pause")).toBeNull();
    expect(screen.queryByTestId("upload-job-ok-cancel")).toBeNull();
  });

  it("closes without cancelling anything", () => {
    const props = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });

    fireEvent.click(screen.getByTestId("upload-panel-close"));

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const props = renderPanel({ jobs: [job({ id: "run" })] });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the aggregate speed and the remaining time", () => {
    renderPanel({
      jobs: [job({ id: "run", uploaded: 0, total: 10 * 1024 * 1024 })],
      aggregateBytesPerSec: 1024 * 1024,
    });

    expect(screen.getByTestId("upload-panel-speed").textContent).toContain(
      `${en.upload.speed}: 1 MB/s`,
    );
    expect(screen.getByTestId("upload-panel-eta").textContent).toContain(
      `${en.upload.eta}: 0:10`,
    );
  });
});
