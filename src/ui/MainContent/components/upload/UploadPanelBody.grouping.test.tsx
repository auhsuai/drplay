// @vitest-environment jsdom
// UploadPanelBody (P12c2): the body folds folder picks into groups but must not
// reorder the queue. A user can upload a folder, drop two loose songs, then pick
// another folder — the panel is a log of that, not a sorted inventory.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TFunction } from "i18next";
import en from "../../../../locales/en/translation.json";
import { UploadPanelBody } from "./UploadPanelBody";
import type { UploadJob } from "../../../../utils/uploadQueue";

vi.mock("../../../../utils/uploadQueue", () => ({
  pauseJob: vi.fn(() => Promise.resolve(true)),
  resumeJob: vi.fn(() => Promise.resolve(true)),
  cancelJob: vi.fn(() => Promise.resolve(true)),
  enqueueUploads: vi.fn(() => []),
  retryTelegramCopyJob: vi.fn(),
  clearFinishedJobs: vi.fn(),
}));

/** Real copy, so a missing key fails instead of echoing itself. */
const t = ((key: string, options?: Record<string, unknown>) => {
  const parts = key.split(".");
  let template: unknown = en;
  for (const part of parts) {
    template =
      typeof template === "object" && template !== null
        ? (template as Record<string, unknown>)[part]
        : undefined;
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
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

/** The order the panel actually renders, by the ids that carry information. */
const TRACKED = [
  "upload-group-b1",
  "upload-group-b2",
  "upload-job-loose-1",
  "upload-job-loose-2",
];

function renderOrder(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-testid]"))
    .map((element) => element.dataset.testid ?? "")
    .filter((id) => TRACKED.includes(id));
}

afterEach(cleanup);

describe("UploadPanelBody - folder grouping (P12c2)", () => {
  it("renders one group and the loose rows, interleaved in queue order", () => {
    const { container } = render(
      <UploadPanelBody
        jobs={[
          job({
            id: "a",
            batchId: "b1",
            folderName: "Album",
            relativePath: "Album/a.mp3",
          }),
          job({
            id: "b",
            batchId: "b1",
            folderName: "Album",
            relativePath: "Album/b.mp3",
          }),
          job({ id: "loose-1", batchId: "b2", fileName: "one.mp3" }),
          job({ id: "loose-2", batchId: "b3", fileName: "two.mp3" }),
        ]}
        t={t}
      />,
    );

    // One header for the whole pick, not one row per file.
    const header = screen.getByTestId("upload-group-b1");
    expect(header.textContent).toContain("Album");
    // Folded by default while it is still uploading.
    expect(screen.queryByTestId("upload-job-a")).toBeNull();

    // Interleaved: the folder pick came first, then the two loose files.
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-testid]"))
        .map((element) => element.dataset.testid ?? "")
        .filter((id) => TRACKED.includes(id)),
    ).toEqual(["upload-group-b1", "upload-job-loose-1", "upload-job-loose-2"]);

    // Both loose files are still their own rows (they have no folder to join).
    expect(screen.getByTestId("upload-job-loose-1")).toBeTruthy();
    expect(screen.getByTestId("upload-job-loose-2")).toBeTruthy();
  });

  it("keeps two folder picks apart and in first-seen order", () => {
    render(
      <UploadPanelBody
        jobs={[
          job({ id: "a", batchId: "b1", folderName: "Album" }),
          job({ id: "x", batchId: "b2", folderName: "Live" }),
        ]}
        t={t}
      />,
    );

    expect(renderOrder()).toEqual(["upload-group-b1", "upload-group-b2"]);
    expect(screen.getByTestId("upload-group-b1").textContent).toContain(
      "Album",
    );
    expect(screen.getByTestId("upload-group-b2").textContent).toContain("Live");
  });

  it("expands a folder in place, without reordering the rest", () => {
    render(
      <UploadPanelBody
        jobs={[
          job({ id: "a", batchId: "b1", folderName: "Album" }),
          job({ id: "loose-1", batchId: "b2" }),
        ]}
        t={t}
      />,
    );

    fireEvent.click(screen.getByTestId("upload-group-b1"));

    expect(screen.getByTestId("upload-job-a")).toBeTruthy();
    // The loose row is still after the folder's header.
    expect(renderOrder()).toEqual(["upload-group-b1", "upload-job-loose-1"]);
  });

  it("keeps the settled-panel summary and its details toggle", () => {
    render(
      <UploadPanelBody
        jobs={[
          job({
            id: "a",
            batchId: "b1",
            folderName: "Album",
            status: "succeeded",
            uploaded: 1000,
          }),
          job({
            id: "b",
            batchId: "b1",
            folderName: "Album",
            status: "succeeded",
            uploaded: 1000,
          }),
        ]}
        t={t}
      />,
    );

    // P10 is untouched: everything settled -> one sentence, no rows at all.
    expect(screen.getByTestId("upload-panel-summary")).toBeTruthy();
    expect(screen.queryByTestId("upload-group-b1")).toBeNull();

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(screen.getByTestId("upload-group-b1")).toBeTruthy();
  });

  it("shows a settled folder's failure without a click", () => {
    render(
      <UploadPanelBody
        jobs={[
          job({
            id: "a",
            batchId: "b1",
            folderName: "Album",
            status: "succeeded",
            uploaded: 1000,
          }),
          job({
            id: "bad",
            batchId: "b1",
            folderName: "Album",
            status: "failed",
            uploaded: 0,
          }),
        ]}
        t={t}
      />,
    );

    // The panel is collapsed to its partial summary, yet the failing row (and
    // its retry button) is on screen: the group auto-opens for it.
    expect(screen.getByTestId("upload-panel-summary")).toBeTruthy();
    expect(screen.getByTestId("upload-job-bad-retry")).toBeTruthy();
  });

  it("keeps a skipped folder behind the settled summary until details open", () => {
    render(
      <UploadPanelBody
        jobs={[
          job({
            id: "dup",
            batchId: "b1",
            folderName: "Album",
            status: "skipped",
            uploaded: 0,
          }),
        ]}
        t={t}
      />,
    );

    expect(screen.getByTestId("upload-panel-summary")).toBeTruthy();
    expect(screen.queryByTestId("upload-group-b1")).toBeNull();

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(screen.getByTestId("upload-group-b1")).toBeTruthy();
  });
});
