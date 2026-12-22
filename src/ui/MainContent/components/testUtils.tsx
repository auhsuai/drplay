// @vitest-environment jsdom
// UploadPanel: one row per job, a live bar, per-job controls, and closing the
// panel NEVER stops the transfer (both FABs reopen it while the queue keeps
// draining). P8 also pinned the panel to a non-modal `role="region"`, made the
// bars meaningful (only while bytes move), and added the armed "Cancel all".
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TFunction } from "i18next";
import { UploadPanel } from "./UploadPanel";
import {
  cancelJob,
  clearFinishedJobs,
  pauseJob,
  resumeJob,
  retryJob,
  type UploadJob,
} from "../../../utils/uploadQueue";
import en from "../../../locales/en/translation.json";

vi.mock("../../../utils/uploadQueue", () => ({
  pauseJob: vi.fn(() => Promise.resolve(true)),
  resumeJob: vi.fn(() => Promise.resolve(true)),
  cancelJob: vi.fn(() => Promise.resolve(true)),
  retryJob: vi.fn(() => Promise.resolve()),
  clearFinishedJobs: vi.fn(),
}));

// Resolve keys against the shipped English copy (same stub as
// DownloadPanel.test.tsx): asserting on real strings catches a wrong key.
//
// Plural selection mirrors i18next's order: when `count` is a number the
// `_one`/`_other` variant WINS over the bare key. That is what the real
// library does, so a key that only exists in singular form cannot pass here.
export function lookup(key: string): unknown {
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

export function resolveTemplate(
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

export function interpolate(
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

export const t = ((key: string, options?: Record<string, unknown>) => {
  const template = resolveTemplate(key, options);
  return template === undefined ? key : interpolate(template, options);
}) as unknown as TFunction;

/** Same resolution + interpolation as the stub above, for expected strings in
 *  assertions (throws instead of echoing the key, so a typo is loud). */
export function copy(
  key: string,
  options: Record<string, number> = {},
): string {
  const template = resolveTemplate(key, options);
  if (template === undefined) throw new Error(`missing copy: ${key}`);
  return interpolate(template, options);
}

export const MB = 1024 * 1024;

export function job(over: Partial<UploadJob>): UploadJob {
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

export type PanelProps = Parameters<typeof UploadPanel>[0];

/** P10: a settled panel collapses to one sentence, so row-level behaviour is
 *  asserted with the list opened first — exactly the path a user takes. */
export function expandDetails(): void {
  fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));
}

export function renderPanel(over: Partial<PanelProps> = {}) {
  const props: PanelProps = {
    open: true,
    onClose: vi.fn(),
    onHideFab: vi.fn(),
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
  vi.mocked(retryJob).mockClear();
  vi.mocked(clearFinishedJobs).mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
