// @vitest-environment jsdom
// UploadPanel: one row per job, a live bar, per-job controls, and closing the
// panel NEVER stops the transfer (both FABs reopen it while the queue keeps
// draining). P8 also pinned the panel to a non-modal `role="region"`, made the
// bars meaningful (only while bytes move), and added the armed "Cancel all".
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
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
  clearFinishedJobs,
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
  retryTelegramCopyJob: vi.fn(),
  clearFinishedJobs: vi.fn(),
}));

// Resolve keys against the shipped English copy (same stub as
// DownloadPanel.test.tsx): asserting on real strings catches a wrong key.
//
// Plural selection mirrors i18next's order: when `count` is a number the
// `_one`/`_other` variant WINS over the bare key. That is what the real
// library does, so a key that only exists in singular form cannot pass here.
function lookup(key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (acc, part) =>
        typeof acc === "object" && acc !== null
          ? (acc as Record<string, unknown>)[part]
          : undefined,
      en,
    );
}

function resolveTemplate(
  key: string,
  options?: Record<string, unknown>,
): string | undefined {
  let template: unknown = lookup(key);
  if (typeof options?.count === "number") {
    const plural = lookup(`${key}_${options.count === 1 ? "one" : "other"}`);
    if (typeof plural === "string") template = plural;
  }
  return typeof template === "string" ? template : undefined;
}

function interpolate(
  template: string,
  options?: Record<string, unknown>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const value = options?.[name];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : "";
  });
}

const t = ((key: string, options?: Record<string, unknown>) => {
  const template = resolveTemplate(key, options);
  return template === undefined ? key : interpolate(template, options);
}) as unknown as TFunction;

/** Same resolution + interpolation as the stub above, for expected strings in
 *  assertions (throws instead of echoing the key, so a typo is loud). */
function copy(key: string, options: Record<string, number> = {}): string {
  const template = resolveTemplate(key, options);
  if (template === undefined) throw new Error(`missing copy: ${key}`);
  return interpolate(template, options);
}

const MB = 1024 * 1024;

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
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

type PanelProps = Parameters<typeof UploadPanel>[0];

/** P10: a settled panel collapses to one sentence, so row-level behaviour is
 *  asserted with the list opened first — exactly the path a user takes. */
function expandDetails(): void {
  fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));
}

function renderPanel(over: Partial<PanelProps> = {}) {
  const props: PanelProps = {
    open: true,
    onClose: vi.fn(),
    jobs: [] as UploadJob[],
    aggregateBytesPerSec: 0,
    t,
    ...over,
  };
  const utils = render(<UploadPanel {...props} />);
  return {
    props,
    rerender: (next: Partial<PanelProps>) => {
      utils.rerender(<UploadPanel {...props} {...next} />);
    },
  };
}

beforeEach(() => {
  vi.mocked(pauseJob).mockClear();
  vi.mocked(resumeJob).mockClear();
  vi.mocked(cancelJob).mockClear();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(clearFinishedJobs).mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
    // The header count carries its unit instead of a bare "1 of 3".
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      copy("upload.count", { done: 1, count: 3 }),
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

  it("renders a row progressbar only while the job can still move", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500 }),
        job({ id: "hold", status: "paused", uploaded: 500 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    expect(screen.getByTestId("upload-job-run-progress")).toBeTruthy();
    expect(screen.getByTestId("upload-job-hold-progress")).toBeTruthy();
    // A settled row used to keep a full-width rail that read as a divider.
    for (const id of ["wait", "ok", "bad", "gone"]) {
      expect(screen.queryByTestId(`upload-job-${id}-progress`)).toBeNull();
    }
  });

  it("picks each row's icon from the file's MIME type", () => {
    renderPanel({
      jobs: [
        job({ id: "song", mimeType: "audio/mpeg" }),
        job({ id: "clip", mimeType: "video/mp4" }),
        job({ id: "doc", mimeType: "application/pdf" }),
      ],
    });

    const glyph = (id: string) =>
      screen.getByTestId(`upload-job-${id}`).querySelector("svg");

    expect(glyph("song")?.getAttribute("class")).toContain("lucide-music");
    expect(glyph("clip")?.getAttribute("class")).toContain("lucide-film");
    expect(glyph("doc")?.getAttribute("class")).toContain("lucide-file");
    // Decorative: the file name next to it is the accessible text.
    expect(glyph("song")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("states a finished row's size once instead of 'X / X'", () => {
    const total = Math.round(44.9 * MB);
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: total, total }),
        job({ id: "gone", status: "cancelled", uploaded: 400, total }),
      ],
    });
    // P10: a settled panel collapses; the row is still one click away.
    expandDetails();

    const done = screen.getByTestId("upload-job-ok-size");
    expect(done.textContent).toBe("44.9 MB");
    expect(done.textContent).not.toContain(" / ");
    // The old row printed "44.9 MB / 44.9 MB", which reads as a glitch.
    expect(screen.queryByText("44.9 MB / 44.9 MB")).toBeNull();
    // A cancelled row reports what the file was worth, not the bytes it managed
    // to send before the user pulled the plug.
    expect(screen.getByTestId("upload-job-gone-size").textContent).toBe(
      "44.9 MB",
    );
  });

  it("says 'finalizing' once every byte is sent but the server is not done", () => {
    renderPanel({
      jobs: [job({ id: "run", status: "uploading", uploaded: 1000 })],
    });

    expect(screen.getByTestId("upload-job-run-status").textContent).toBe(
      en.upload.status.finalizing,
    );
    // The bar is still there (the row is not settled) and reads 100%.
    expect(
      screen
        .getByTestId("upload-job-run-progress")
        .getAttribute("aria-valuenow"),
    ).toBe("100");
  });

  it("shows the localized message for a failed job and retries it", () => {
    const failed = job({
      id: "bad",
      status: "failed",
      uploaded: 0,
      error: { code: "network", message: "network: dropped" },
      // P9: a retried file must stay in the pick it came from.
      batchId: "b1",
      folderName: "Album",
      relativePath: "Album/a.mp3",
    });
    renderPanel({ jobs: [failed] });

    expect(screen.getByTestId("upload-job-bad-error").textContent).toBe(
      en.upload.errors.network,
    );

    fireEvent.click(screen.getByTestId("upload-job-bad-retry"));

    // Retry re-queues the SAME file, handing the Drive id back so a second
    // creation cannot happen — and the batch/folder shape back so the retry is
    // not silently split into a new batch (P9).
    expect(enqueueUploads).toHaveBeenCalledWith(
      [
        {
          filePath: failed.filePath,
          fileName: failed.fileName,
          mimeType: failed.mimeType,
          totalSize: failed.totalSize,
          clientGeneratedId: undefined,
          batchId: "b1",
          folderName: "Album",
          relativePath: "Album/a.mp3",
        },
      ],
      "FOLDER-1",
    );
  });

  it("retries every failed job through the same input mapping (batch kept)", () => {
    const first = job({
      id: "bad-1",
      status: "failed",
      uploaded: 0,
      batchId: "b1",
      folderName: "Album",
      relativePath: "Album/a.mp3",
    });
    const second = job({
      id: "bad-2",
      status: "failed",
      uploaded: 0,
      batchId: "b2",
      folderName: undefined,
      relativePath: "b.mp3",
    });
    renderPanel({ jobs: [first, second] });

    fireEvent.click(screen.getByTestId("upload-panel-retry-all"));

    // One enqueue call per failed row, each carrying its OWN pick identity —
    // `retry_all` shares `retryInput` with the per-row retry, so it cannot drift.
    expect(enqueueUploads).toHaveBeenCalledTimes(2);
    expect(enqueueUploads).toHaveBeenNthCalledWith(
      1,
      [
        expect.objectContaining({
          batchId: "b1",
          folderName: "Album",
          relativePath: "Album/a.mp3",
        }),
      ],
      "FOLDER-1",
    );
    expect(enqueueUploads).toHaveBeenNthCalledWith(
      2,
      [
        expect.objectContaining({
          batchId: "b2",
          folderName: undefined,
          relativePath: "b.mp3",
        }),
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
    // P10: settled -> collapsed; the row itself is unchanged once opened.
    expandDetails();

    const row = screen.getByTestId("upload-job-ok");
    expect(within(row).getByTestId("upload-job-ok-done")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-ok-pause")).toBeNull();
    expect(screen.queryByTestId("upload-job-ok-cancel")).toBeNull();
  });

  it("keeps the size and status columns fixed and drops the per-row speed", () => {
    renderPanel({
      jobs: [
        job({ id: "run", uploaded: 500, speedBytesPerSec: 2 * MB }),
        job({ id: "short", uploaded: 10, total: 1000 }),
      ],
    });

    const size = screen.getByTestId("upload-job-run-size");
    expect(size.className).toContain("tabular-nums");
    expect(size.className).toContain("w-24");
    expect(size.className).toContain("shrink-0");

    const status = screen.getByTestId("upload-job-run-status");
    expect(status.className).toContain("w-[4.75rem]");
    expect(status.className).toContain("truncate");

    // The controls sit in their own fixed slot, so a row with two buttons and a
    // row with none keep the columns above in the same place.
    expect(screen.getByTestId("upload-job-run-controls").className).toContain(
      "w-14",
    );
    expect(screen.getByTestId("upload-job-short-controls").className).toContain(
      "w-14",
    );

    // The name keeps every leftover pixel, which is why the speed column left.
    const name = within(screen.getByTestId("upload-job-run")).getByTitle(
      "a.mp3",
    );
    expect(name.className).toContain("flex-1");
    expect(name.className).toContain("min-w-0");

    // The total speed still shows in the header, so nothing was lost.
    expect(
      within(screen.getByTestId("upload-job-run")).queryByText(/\/s$/),
    ).toBeNull();
  });

  it("closes without cancelling anything", () => {
    const { props } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });

    fireEvent.click(screen.getByTestId("upload-panel-close"));

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const { props } = renderPanel({ jobs: [job({ id: "run" })] });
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

  it("is a non-modal region, not a dialog", () => {
    renderPanel({ jobs: [job({ id: "run" })] });

    const panel = screen.getByTestId("upload-panel");
    expect(panel.getAttribute("role")).toBe("region");
    expect(panel.getAttribute("aria-label")).toBe(en.upload.title);
    // No backdrop, no focus trap, no aria-modal: calling it a dialog would lie.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the aggregate bar only while a job is still moving", () => {
    const { rerender } = renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500, total: 1000 }),
      ],
    });

    const bar = screen.getByTestId("upload-panel-progress");
    expect(bar.getAttribute("role")).toBe("progressbar");
    expect(bar.getAttribute("aria-label")).toBe(en.upload.total_progress);
    expect(bar.getAttribute("aria-valuenow")).toBe("50");

    rerender({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500, total: 1000 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000, total: 1000 }),
      ],
    });
    // Still live (25 MB of 50 MB), so the bar stays.
    expect(
      screen.getByTestId("upload-panel-progress").getAttribute("aria-valuenow"),
    ).toBe("75");

    // All terminal: a finished panel carries no bar at all.
    rerender({
      jobs: [
        job({ id: "run", status: "succeeded", uploaded: 1000, total: 1000 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000, total: 1000 }),
      ],
    });
    expect(screen.queryByTestId("upload-panel-progress")).toBeNull();
  });

  it("computes the aggregate bar over bytes, not files", () => {
    // 100 MB file at 10% + nine 1 MB files at 100%: 19 MB of 109 MB.
    // Counting files would say 90%.
    renderPanel({
      jobs: [
        job({
          id: "big",
          status: "uploading",
          uploaded: 10 * MB,
          total: 100 * MB,
        }),
        ...Array.from({ length: 9 }, (_unused, index) =>
          job({
            id: `small-${String(index)}`,
            status: "succeeded",
            uploaded: MB,
            total: MB,
          }),
        ),
      ],
    });

    expect(
      screen.getByTestId("upload-panel-progress").getAttribute("aria-valuenow"),
    ).toBe("17");
  });

  it("titles the panel by state and counts with its unit", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      en.upload.title_uploading,
    );

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded" }),
        job({ id: "two", status: "succeeded" }),
      ],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done", { done: 2, count: 2 }),
    );

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded" }),
        job({ id: "two", status: "failed" }),
      ],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_partial", { done: 1, total: 2, failed: 1 }),
    );
  });

  it("requires a second click before cancelling everything", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });

    const button = screen.getByTestId("upload-panel-cancel-all");
    expect(button.textContent).toBe(en.upload.cancel_all);

    fireEvent.click(button);

    // Armed, not executed: cancelling throws away the bytes already sent.
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);
    expect(button.getAttribute("aria-label")).toBe(
      en.upload.cancel_all_confirm,
    );
    expect(cancelJob).not.toHaveBeenCalled();

    fireEvent.click(button);

    expect(cancelJob).toHaveBeenCalledTimes(3);
    expect(cancelJob).toHaveBeenCalledWith("run");
    expect(cancelJob).toHaveBeenCalledWith("hold");
    expect(cancelJob).toHaveBeenCalledWith("wait");
    // A finished job is not "active" and must not be cancelled again.
    expect(cancelJob).not.toHaveBeenCalledWith("ok");
    expect(button.textContent).toBe(en.upload.cancel_all);
  });

  it("disarms 'Cancel all' by itself after the confirm window", () => {
    vi.useFakeTimers();
    renderPanel({ jobs: [job({ id: "run", status: "uploading" })] });

    const button = screen.getByTestId("upload-panel-cancel-all");
    fireEvent.click(button);
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(button.textContent).toBe(en.upload.cancel_all);
    // The next click arms again instead of cancelling: the window had closed.
    fireEvent.click(button);
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("hides 'Cancel all' when nothing is left to cancel", () => {
    renderPanel({ jobs: [job({ id: "ok", status: "succeeded" })] });
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();
  });

  it("announces the settled verdict once, and not on every progress tick", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading", uploaded: 100 })],
    });

    const live = () => screen.getByTestId("upload-panel-live");
    expect(live().getAttribute("aria-live")).toBe("polite");
    expect(live().getAttribute("role")).toBe("status");
    expect(live().className).toContain("sr-only");
    expect(live().textContent).toBe("");

    // Bytes moved, status did not: the live region stays silent.
    rerender({
      jobs: [job({ id: "run", status: "uploading", uploaded: 900 })],
    });
    expect(live().textContent).toBe("");

    rerender({
      jobs: [job({ id: "run", status: "succeeded", uploaded: 1000 })],
    });
    expect(live().textContent).toBe(
      copy("upload.title_done", { done: 1, count: 1 }),
    );

    // ...and it does not repeat itself while the panel sits there.
    rerender({
      jobs: [job({ id: "run", status: "succeeded", uploaded: 1000 })],
    });
    expect(live().textContent).toBe(
      copy("upload.title_done", { done: 1, count: 1 }),
    );
  });
});

describe("UploadPanel - collapse when finished (P10)", () => {
  /** The case the user reported: eleven uploads, eleven permanent rows. */
  function elevenSucceeded(): UploadJob[] {
    return Array.from({ length: 11 }, (_unused, index) =>
      job({
        id: `ok-${String(index)}`,
        status: "succeeded",
        uploaded: 1000,
      }),
    );
  }

  const rows = () => screen.queryAllByRole("listitem");

  it("replaces eleven finished rows with one sentence", () => {
    renderPanel({ jobs: elevenSucceeded() });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done", { count: 11 }),
    );
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
    // Not one row is rendered: this is what used to grow forever.
    expect(rows()).toHaveLength(0);
    expect(screen.queryByTestId("upload-job-ok-0")).toBeNull();
  });

  it("opens the full list on 'Show details' and folds it back", () => {
    renderPanel({ jobs: elevenSucceeded() });

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(rows()).toHaveLength(11);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.hide_details,
    );

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(rows()).toHaveLength(0);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
  });

  it("comes back collapsed after the panel is closed and reopened", () => {
    const { rerender } = renderPanel({ jobs: elevenSucceeded() });
    expandDetails();
    expect(rows()).toHaveLength(11);

    // Closing only hides the panel (the transfer must survive); reopening it
    // must NOT resume an expansion the user has already left behind.
    rerender({ open: false });
    rerender({ open: true });

    expect(rows()).toHaveLength(0);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
  });

  it("keeps the failed rows on screen even while collapsed", () => {
    const failed = job({ id: "bad", status: "failed", uploaded: 0 });
    renderPanel({ jobs: [...elevenSucceeded().slice(0, 10), failed] });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_partial", { done: 10, count: 11, failed: 1 }),
    );
    // A collapsed failure would hide the only route to a retry.
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId("upload-job-bad").dataset.status).toBe("failed");
    expect(screen.getByTestId("upload-job-bad-retry")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-ok-0")).toBeNull();
  });

  it("shows every row again when the queue is still running", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });

    expect(screen.queryByTestId("upload-panel-summary")).toBeNull();
    expect(screen.queryByTestId("upload-panel-details-toggle")).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("locks the header count line against flex shrink when details expand the panel", () => {
    // The panel is a max-height flex column. Expanding 11 rows makes the body's
    // content taller than the panel, so the column has negative free space and
    // shrinks its children. The count line is the only fixed-height sibling with
    // `overflow-hidden` (automatic min-height 0), so without `shrink-0` flexbox
    // crushes it to a sliver and clips the text under the title.
    renderPanel({ jobs: elevenSucceeded() });

    const countLine = screen.getByTestId("upload-panel-count").parentElement;
    expect(countLine).not.toBeNull();
    expect(countLine?.className).toContain("h-6");
    expect(countLine?.className).toContain("overflow-hidden");
    expect(countLine?.className).toContain("shrink-0");

    expandDetails();
    expect(screen.getByTestId("upload-panel-count").parentElement).toBe(
      countLine,
    );
    expect(countLine?.className).toContain("shrink-0");
  });

  it("offers 'Clear completed' only once a job has finished", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });
    expect(screen.queryByTestId("upload-panel-clear-finished")).toBeNull();

    rerender({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });
    const button = screen.getByTestId("upload-panel-clear-finished");
    expect(button.textContent).toBe(en.upload.clear_finished);
    // A plain action, not a destructive one: no red paint.
    expect(button.className).not.toContain("text-red");

    fireEvent.click(button);

    expect(clearFinishedJobs).toHaveBeenCalledTimes(1);
    // It never cancels anything on the way out.
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("counts a cancelled job as something to clear", () => {
    renderPanel({ jobs: [job({ id: "gone", status: "cancelled" })] });

    expect(screen.getByTestId("upload-panel-clear-finished")).toBeTruthy();
  });
});

// "Uploaded 1 files" was the visible bug: the English copy has a singular form
// for exactly one file, and i18next only picks it when the call passes `count`.
describe("UploadPanel - plural copy (P11)", () => {
  it("says 'file' for one file and 'files' for many", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "one", status: "succeeded", uploaded: 1000 })],
    });

    const summary = () => screen.getByTestId("upload-panel-summary");
    const title = () => screen.getByTestId("upload-panel-title");

    expect(summary().textContent).toBe("Uploaded 1 file");
    expect(summary().textContent).not.toContain("files");
    // The title pluralises on the total, which equals the done count here.
    expect(title().textContent).toBe("Uploaded 1 of 1 file");

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded", uploaded: 1000 }),
        job({ id: "two", status: "succeeded", uploaded: 1000 }),
      ],
    });

    expect(summary().textContent).toBe("Uploaded 2 files");
    expect(title().textContent).toBe("Uploaded 2 of 2 files");
  });

  it("pluralises the partial summary and the header count on the total", () => {
    renderPanel({
      jobs: [
        job({ id: "one", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      "Uploaded 1 of 2 files · 1 failed",
    );
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      "1 of 2 files",
    );
  });

  it("keeps the singular header count without a total to pluralise", () => {
    renderPanel({
      jobs: [job({ id: "one", status: "uploading", uploaded: 250 })],
    });

    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      "0 of 1 file",
    );
  });
});

describe("UploadPanel - Pause all / Resume all", () => {
  it("shows Pause all while an active job exists and pauses only active jobs", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 250 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "hold", status: "paused", uploaded: 250 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    const pauseAll = screen.getByTestId("upload-panel-pause-all");
    expect(pauseAll.textContent).toBe(en.upload.pause_all);
    const resumeAll = screen.getByTestId("upload-panel-resume-all");
    expect(resumeAll.textContent).toBe(en.upload.resume_all);

    fireEvent.click(pauseAll);

    expect(pauseJob).toHaveBeenCalledTimes(2);
    expect(pauseJob).toHaveBeenCalledWith("run");
    expect(pauseJob).toHaveBeenCalledWith("wait");
    expect(pauseJob).not.toHaveBeenCalledWith("hold");
    expect(pauseJob).not.toHaveBeenCalledWith("ok");
    expect(pauseJob).not.toHaveBeenCalledWith("bad");
    expect(pauseJob).not.toHaveBeenCalledWith("gone");
    expect(resumeJob).not.toHaveBeenCalled();
  });

  it("shows Resume all while a paused job exists and resumes only paused jobs", () => {
    renderPanel({
      jobs: [
        job({ id: "hold", status: "paused", uploaded: 250 }),
        job({ id: "hold2", status: "paused", uploaded: 100 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
      ],
    });

    const resumeAll = screen.getByTestId("upload-panel-resume-all");
    expect(resumeAll.textContent).toBe(en.upload.resume_all);
    // No active job: Pause all is gone while Resume all stays.
    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();

    fireEvent.click(resumeAll);

    expect(resumeJob).toHaveBeenCalledTimes(2);
    expect(resumeJob).toHaveBeenCalledWith("hold");
    expect(resumeJob).toHaveBeenCalledWith("hold2");
    expect(resumeJob).not.toHaveBeenCalledWith("ok");
    expect(resumeJob).not.toHaveBeenCalledWith("bad");
    expect(pauseJob).not.toHaveBeenCalled();
  });

  it("hides both queue-wide pause buttons when nothing is active or paused", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
  });

  it("shows only Pause all when jobs are active but none are paused", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 250 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-pause-all")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
  });
});

describe("UploadPanel - skipped jobs (Slice 3)", () => {
  it("renders a skipped row as neutral history with no controls or error", () => {
    renderPanel({
      jobs: [
        job({
          id: "dup",
          status: "skipped",
          uploaded: 0,
          error: { code: "network", message: "network: dropped" },
        }),
      ],
    });
    expandDetails();

    const row = screen.getByTestId("upload-job-dup");
    expect(row.dataset.status).toBe("skipped");
    expect(screen.getByTestId("upload-job-dup-status").textContent).toBe(
      en.upload.status.skipped,
    );
    expect(screen.getByTestId("upload-job-dup-skipped")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-dup-progress")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-retry")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-cancel")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-pause")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-resume")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-error")).toBeNull();
    expect(screen.getByTestId("upload-job-dup-size").textContent).not.toContain(
      " / ",
    );
  });

  it("counts skipped beside succeeded as finished and never as failure", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "dup", status: "skipped", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done_skipped", { done: 1, count: 2, skipped: 1 }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done_skipped", { count: 1, skipped: 1 }),
    );
    expect(
      screen.getByTestId("upload-panel-summary").textContent,
    ).not.toContain("failed");
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      copy("upload.count", { done: 1, count: 2 }),
    );
    expect(screen.getByTestId("upload-panel-clear-finished")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-retry-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();

    expandDetails();
    expect(screen.getByTestId("upload-job-dup").dataset.status).toBe("skipped");
  });

  it("treats a skipped-only queue as finished, with no failed controls", () => {
    renderPanel({
      jobs: [job({ id: "dup", status: "skipped", uploaded: 0 })],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done_skipped", { done: 0, count: 1, skipped: 1 }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done_skipped", { count: 0, skipped: 1 }),
    );
    expect(
      screen.getByTestId("upload-panel-summary").textContent,
    ).not.toContain("failed");
    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-retry-all")).toBeNull();

    fireEvent.click(screen.getByTestId("upload-panel-clear-finished"));
    expect(clearFinishedJobs).toHaveBeenCalledTimes(1);
  });

  it("keeps failed counting separate when skipped jobs are mixed in", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "dup", status: "skipped", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_partial_skipped", {
        done: 1,
        count: 3,
        failed: 1,
        skipped: 1,
      }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_partial_skipped", {
        done: 1,
        count: 3,
        failed: 1,
        skipped: 1,
      }),
    );
    expect(screen.getByTestId("upload-job-bad")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-dup")).toBeNull();

    expandDetails();
    expect(screen.getByTestId("upload-job-dup").dataset.status).toBe("skipped");
  });

  it("does not count skipped bytes as remaining work", () => {
    renderPanel({
      jobs: [
        job({
          id: "run",
          status: "uploading",
          uploaded: 0,
          total: 10 * MB,
        }),
        job({
          id: "dup",
          status: "skipped",
          uploaded: 0,
          total: 100 * MB,
        }),
      ],
      aggregateBytesPerSec: MB,
    });

    expect(screen.getByTestId("upload-panel-eta").textContent).toContain(
      `${en.upload.eta}: 0:10`,
    );
  });
});
