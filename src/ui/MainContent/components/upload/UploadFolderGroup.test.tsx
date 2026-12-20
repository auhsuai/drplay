// @vitest-environment jsdom
// UploadFolderGroup (P12c2): one header per folder pick, folded by default, with
// the counts the panel title already uses. Two rules are pinned here because
// they are the whole point of the component: a finished folder must not spend
// fifty rows on screen, and a folder with a failure can never hide that failure
// (the same "a failure is never hidden" rule P10 applied to the panel).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { TFunction } from "i18next";
import en from "../../../../locales/en/translation.json";
import { groupUploadJobs } from "./uploadPanelModel";
import { UploadFolderGroup } from "./UploadFolderGroup";
import type { UploadJob } from "../../../../utils/uploadQueue";

vi.mock("../../../../utils/uploadQueue", () => ({
  pauseJob: vi.fn(() => Promise.resolve(true)),
  resumeJob: vi.fn(() => Promise.resolve(true)),
  cancelJob: vi.fn(() => Promise.resolve(true)),
  enqueueUploads: vi.fn(() => []),
  retryTelegramCopyJob: vi.fn(),
  clearFinishedJobs: vi.fn(),
}));

// Same real-copy stub as UploadPanel.test.tsx: a wrong key must fail loudly
// instead of rendering the key back.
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

function copy(key: string, options: Record<string, string | number>): string {
  const template = resolveTemplate(key, options);
  if (template === undefined) throw new Error(`missing copy: ${key}`);
  return interpolate(template, options);
}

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
    folderName: "Album",
    relativePath: "Album/a.mp3",
    ...over,
  };
}

/** The group the panel would build for these jobs — the real fold, not a
 *  hand-written fixture, so the component and the model cannot drift apart. */
function groupOf(jobs: UploadJob[]) {
  const [group] = groupUploadJobs(jobs).folders;
  if (group === undefined) throw new Error("no folder group built");
  return group;
}

function renderGroup(jobs: UploadJob[]) {
  return render(
    <ul>
      <UploadFolderGroup group={groupOf(jobs)} t={t} />
    </ul>,
  );
}

function header() {
  return screen.getByTestId("upload-group-batch-1");
}

afterEach(cleanup);

describe("UploadFolderGroup", () => {
  it("starts collapsed: the folder name and its counts, no child row", () => {
    renderGroup([
      job({ id: "a", status: "succeeded", uploaded: 1000 }),
      job({ id: "b", status: "uploading" }),
      job({ id: "c", status: "queued", uploaded: 0 }),
    ]);

    // The user asked for exactly this: the folder name and how many files are
    // in it, and the rows only after a click.
    expect(header().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("upload-job-a")).toBeNull();
    expect(screen.queryByTestId("upload-job-b")).toBeNull();
    expect(
      within(header()).getByText(
        copy("upload.group_summary", { done: 1, total: 3 }),
      ),
    ).toBeTruthy();
    // The folder name is truncated, so the full value lives in `title`.
    const name = within(header()).getByTitle("Album");
    expect(name.className).toContain("truncate");
  });

  it("opens on the header click and closes on the next one", () => {
    renderGroup([job({ id: "a" }), job({ id: "b" })]);

    fireEvent.click(header());

    expect(header().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("upload-job-a")).toBeTruthy();
    expect(screen.getByTestId("upload-job-b")).toBeTruthy();

    fireEvent.click(header());

    expect(header().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("upload-job-a")).toBeNull();
  });

  it("points aria-controls at the list it actually fills", () => {
    renderGroup([job({ id: "a" })]);

    const controls = header().getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    // The target exists while collapsed too: a dangling id is a broken promise.
    expect(document.getElementById(controls ?? "")).toBeTruthy();

    fireEvent.click(header());

    const list = document.getElementById(controls ?? "");
    expect(list?.contains(screen.getByTestId("upload-job-a"))).toBe(true);
    // Still a list of rows, so `role=listitem` queries keep working.
    expect(within(list as HTMLElement).getAllByRole("listitem")).toHaveLength(
      1,
    );
  });

  it("is born OPEN when the folder holds a failure", () => {
    renderGroup([
      job({ id: "ok", status: "succeeded", uploaded: 1000 }),
      job({
        id: "bad",
        status: "failed",
        uploaded: 0,
        error: { code: "network", message: "network: dropped" },
      }),
    ]);

    // No click: a hidden failure would hide the only retry button on screen.
    expect(header().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("upload-job-bad")).toBeTruthy();
    expect(screen.getByTestId("upload-job-bad-retry")).toBeTruthy();
  });

  it("still lets the user fold a failing folder shut", () => {
    renderGroup([job({ id: "bad", status: "failed", uploaded: 0 })]);

    fireEvent.click(header());

    // The auto-open is a default, not a lock.
    expect(header().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("upload-job-bad")).toBeNull();
  });

  it("says the failure count in words and an icon, not only in red", () => {
    renderGroup([
      job({ id: "a", status: "succeeded", uploaded: 1000 }),
      job({ id: "bad-1", status: "failed", uploaded: 0 }),
      job({ id: "bad-2", status: "failed", uploaded: 0 }),
    ]);

    const badge = screen.getByTestId("upload-group-batch-1-failed");
    expect(badge.textContent).toBe(copy("upload.group_failed", { count: 2 }));
    // Colour alone is not information: the glyph and the words carry it too.
    expect(badge.querySelector("svg")).toBeTruthy();
    expect(badge.className).toContain("text-red");
  });

  it("shows no failure badge for a clean folder", () => {
    renderGroup([job({ id: "a", status: "succeeded", uploaded: 1000 })]);

    expect(screen.queryByTestId("upload-group-batch-1-failed")).toBeNull();
  });

  it("draws a byte-weighted bar only while the folder can still move", () => {
    const { unmount } = renderGroup([
      job({ id: "a", status: "succeeded", uploaded: 1000, total: 1000 }),
      job({ id: "b", status: "uploading", uploaded: 500, total: 1000 }),
    ]);

    const bar = screen.getByTestId("upload-group-batch-1-progress");
    expect(bar.getAttribute("role")).toBe("progressbar");
    // 1500 of 2000 bytes: same arithmetic as the panel's own bar.
    expect(bar.getAttribute("aria-valuenow")).toBe("75");

    unmount();

    renderGroup([
      job({ id: "a", status: "succeeded", uploaded: 1000, total: 1000 }),
      job({ id: "b", status: "failed", uploaded: 0, total: 1000 }),
    ]);

    // Settled folder: a dead 100% rail would just read as a divider.
    expect(screen.queryByTestId("upload-group-batch-1-progress")).toBeNull();
  });

  it("names the toggle for screen readers, including the folder", () => {
    renderGroup([job({ id: "a" })]);

    expect(header().getAttribute("aria-label")).toBe(
      copy("upload.group_expand", { name: "Album" }),
    );

    fireEvent.click(header());

    expect(header().getAttribute("aria-label")).toBe(
      copy("upload.group_collapse", { name: "Album" }),
    );
  });

  it("shows a neutral skipped badge and stays folded for a skipped folder", () => {
    renderGroup([
      job({ id: "a", status: "succeeded", uploaded: 1000 }),
      job({ id: "b", status: "skipped", uploaded: 0 }),
    ]);

    expect(header().getAttribute("aria-expanded")).toBe("false");
    const badge = screen.getByTestId("upload-group-batch-1-skipped");
    expect(badge.textContent).toBe(copy("upload.group_skipped", { count: 1 }));
    expect(badge.querySelector("svg")).toBeTruthy();
    expect(badge.className).not.toContain("text-red");
    expect(screen.queryByTestId("upload-group-batch-1-failed")).toBeNull();
    expect(screen.queryByTestId("upload-group-batch-1-progress")).toBeNull();
  });
});
