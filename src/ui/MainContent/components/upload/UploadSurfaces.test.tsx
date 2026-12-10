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
  requestUploadPanel,
  resetUploadPanelRequestForTests,
} from "../../../../utils/uploadPanelRequest";
import { UploadSurfaces } from "./UploadSurfaces";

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
  UploadPanel: ({ open }: { open: boolean }) =>
    open ? <div data-testid="upload-panel-open" /> : null,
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
});

afterEach(() => {
  cleanup();
  resetUploadPanelRequestForTests();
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
});
