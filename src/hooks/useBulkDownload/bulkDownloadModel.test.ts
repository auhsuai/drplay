import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { DriveItem } from "../../types";
import type { BulkDownloadPlan, PlannedBulkFile } from "../../utils/folderDownload";
import {
  buildSummaryValue,
  displayPath,
  hasDriveItems,
  isTelegramOnlyWithoutTrack,
  newJobId,
  progressItems,
  requiresTokenForPlan,
  resolveOutcomeToast,
} from "./bulkDownloadModel";
import type { BulkFileState } from "./types";

const t = ((key: string) => key) as unknown as TFunction;

function planned(
  rootSegments: string[],
  destRelativePath: string[],
): PlannedBulkFile {
  return {
    rootSegments,
    file: {
      id: "f",
      name: destRelativePath[destRelativePath.length - 1] ?? "file",
      destRelativePath,
    },
  } as unknown as PlannedBulkFile;
}

function state(
  status: BulkFileState["status"],
  overrides: Partial<BulkFileState> = {},
): BulkFileState {
  return {
    planned: planned(["Album"], ["song.mp3"]),
    status,
    downloaded: 0,
    ...overrides,
  };
}

function plan(
  overrides: Partial<BulkDownloadPlan> = {},
): BulkDownloadPlan {
  return {
    files: [],
    skipped: [],
    unavailable: [],
    roots: [],
    truncated: false,
    totalBytes: 0,
    totalFiles: 0,
    ...overrides,
  };
}

describe("useBulkDownload model", () => {
  it("creates a non-empty job id", () => {
    expect(newJobId().length).toBeGreaterThan(0);
  });

  it("joins root segments and the destination path", () => {
    expect(displayPath(planned(["A", "B"], ["c", "d.mp3"]))).toBe(
      "A/B/c/d.mp3",
    );
  });

  it("maps file states into progress items", () => {
    expect(progressItems([state("done", { downloaded: 10, total: 10 })])).toEqual(
      [{ downloaded: 10, total: 10, done: true }],
    );
    expect(progressItems([state("downloading", { downloaded: 1 })])).toEqual([
      { downloaded: 1, total: undefined, done: false },
    ]);
  });

  it("builds the summary from states and the plan's unavailable files", () => {
    const summary = buildSummaryValue({
      wasAborted: true,
      fatalKind: null,
      states: [
        state("done"),
        state("failed", { errorMessage: "boom" }),
        state("failed"),
        state("cancelled"),
      ],
      plan: plan({
        skipped: [{} as never, {} as never],
        unavailable: [{ name: "gone.mp3", kind: "network" } as never],
      }),
      t,
    });
    expect(summary).toEqual({
      completed: 1,
      total: 5,
      failed: [
        { name: "Album/song.mp3", reason: "boom" },
        { name: "Album/song.mp3", reason: "menu.download_failed" },
        { name: "gone.mp3", reason: "menu.download_failed_network" },
      ],
      skipped: 2,
      cancelled: true,
      fatalKind: undefined,
    });
  });

  it("marks cancellation false when a fatal kind is set", () => {
    expect(
      buildSummaryValue({
        wasAborted: true,
        fatalKind: "no_space",
        states: [],
        plan: null,
        t,
      }),
    ).toMatchObject({ cancelled: false, fatalKind: "no_space" });
  });

  it.each([
    [
      { cancelled: true, fatalKind: null, failedCount: 0, skipped: 0, completed: 0, total: 1, dir: "D" },
      { kind: "info", message: "menu.bulk_download_cancelled" },
    ],
    [
      { cancelled: false, fatalKind: "no_space" as const, failedCount: 0, skipped: 0, completed: 0, total: 1, dir: "D" },
      { kind: "error", message: "menu.download_failed_no_space" },
    ],
    [
      { cancelled: false, fatalKind: null, failedCount: 1, skipped: 0, completed: 1, total: 2, dir: "D" },
      { kind: "error", message: "menu.bulk_download_done_partial" },
    ],
    [
      { cancelled: false, fatalKind: null, failedCount: 0, skipped: 1, completed: 1, total: 2, dir: "D" },
      { kind: "success", message: "menu.bulk_download_done_partial" },
    ],
    [
      { cancelled: false, fatalKind: null, failedCount: 0, skipped: 0, completed: 2, total: 2, dir: "D" },
      { kind: "success", message: "menu.bulk_download_done" },
    ],
  ])("resolves the outcome toast", (args, expected) => {
    expect(resolveOutcomeToast({ ...args, t })).toEqual(expected);
  });

  it("detects drive items and telegram-only selections without track info", () => {
    const driveItem = { id: "d1" } as unknown as DriveItem;
    const telegramItem = {
      id: "t1",
      sourceKind: "telegram",
      trackInfo: { id: "x", source: "telegram" },
    } as unknown as DriveItem;
    const telegramWithoutTrack = {
      id: "t2",
      sourceKind: "telegram",
    } as unknown as DriveItem;
    expect(hasDriveItems([driveItem, telegramItem])).toBe(true);
    expect(hasDriveItems([telegramItem])).toBe(false);
    expect(isTelegramOnlyWithoutTrack([telegramItem])).toBe(false);
    expect(isTelegramOnlyWithoutTrack([telegramWithoutTrack])).toBe(true);
    expect(isTelegramOnlyWithoutTrack([driveItem])).toBe(false);
    expect(isTelegramOnlyWithoutTrack([])).toBe(false);
  });

  it("requires a token when any planned file is not a telegram transfer", () => {
    const telegramFile = {
      file: { telegram: { peerId: "p", messageId: 1 } },
    } as unknown as PlannedBulkFile;
    const driveFile = {
      file: { id: "f" },
    } as unknown as PlannedBulkFile;
    expect(requiresTokenForPlan(plan({ files: [telegramFile] }))).toBe(false);
    expect(
      requiresTokenForPlan(plan({ files: [telegramFile, driveFile] })),
    ).toBe(true);
  });
});
