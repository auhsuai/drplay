// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import type { Track } from "../types";
import {
  collectDriveToTelegramFolderInputs,
  copyDriveToTelegramFolder,
  driveToTelegramInputForFolderTrack,
} from "./driveToTelegramFolder";
import { showDriveToTelegramFolderCopySummary } from "./driveToTelegramFolderFeedback";
import { getUploadJobs, resetUploadsForTests } from "./uploadQueue";
import { setUploadStreams } from "./uploadSettings";

const mocks = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  collectMock: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invokeMock,
  Channel: class {
    onmessage: (event: unknown) => void;
    constructor(onmessage: (event: unknown) => void) {
      this.onmessage = onmessage;
    }
  },
}));

vi.mock("./tokenRefresh", () => ({
  getValidToken: vi.fn(() => Promise.resolve("google-token")),
}));

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

vi.mock("./folderTracks", () => ({
  collectFolderTracks: mocks.collectMock,
}));

vi.mock("./simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
  showInfoToast: mocks.showInfoToast,
}));

function track(over: Partial<Track> = {}): Track {
  return {
    id: "drive-1",
    title: "song",
    artist: "",
    streamUrl: "",
    source: "google",
    size: 2048,
    originalName: "song.flac",
    resourceKey: "rk-1",
    parentId: "folder-1",
    parentName: "Albums",
    ...over,
  };
}

const target = { peerId: "self", targetName: "Saved Messages" };

beforeEach(async () => {
  mocks.invokeMock.mockReset();
  mocks.invokeMock.mockReturnValue(new Promise(() => undefined));
  mocks.collectMock.mockReset();
  mocks.showErrorToast.mockReset();
  mocks.showSuccessToast.mockReset();
  mocks.showInfoToast.mockReset();
  resetUploadsForTests();
  await db.uploadSessions.clear();
  useAuthStore.setState({
    googleConnected: true,
    googleProfile: { name: "G", email: "g@example.com", picture: "" },
    activeAccountId: "g@example.com",
  });
  setUploadStreams(4);
});

afterEach(async () => {
  resetUploadsForTests();
  await db.uploadSessions.clear();
  useAuthStore.setState({
    googleConnected: false,
    googleProfile: null,
    activeAccountId: null,
  });
});

describe("driveToTelegramInputForFolderTrack", () => {
  it("maps a playable folder track to a flat input with the original name", () => {
    expect(driveToTelegramInputForFolderTrack(track())).toEqual({
      driveFileId: "drive-1",
      resourceKey: "rk-1",
      fileName: "song.flac",
      mimeType: "audio/flac",
      totalSize: 2048,
      parentId: "folder-1",
    });
  });

  it("drops non-playable files and Telegram tracks", () => {
    expect(
      driveToTelegramInputForFolderTrack(
        track({ originalName: "notes.txt", title: "notes" }),
      ),
    ).toBeNull();
    expect(
      driveToTelegramInputForFolderTrack(
        track({ source: "telegram", originalName: "tg.flac" }),
      ),
    ).toBeNull();
  });
});

describe("collectDriveToTelegramFolderInputs", () => {
  it("keeps only playable media and deduplicates repeated file ids", async () => {
    mocks.collectMock.mockResolvedValue({
      tracks: [
        track(),
        track({ id: "drive-2", originalName: "clip.mp4", title: "clip" }),
        track({ id: "drive-3", originalName: "notes.txt", title: "notes" }),
        track(),
      ],
      truncated: false,
    });

    const result = await collectDriveToTelegramFolderInputs(
      "google-token",
      "folder-1",
      "Albums",
    );

    expect(result.truncated).toBe(false);
    expect(result.inputs.map((input) => input.fileName)).toEqual([
      "song.flac",
      "clip.mp4",
    ]);
  });
});

describe("copyDriveToTelegramFolder", () => {
  it("queues one job per playable file and reports the summary", async () => {
    mocks.collectMock.mockResolvedValue({
      tracks: [
        track(),
        track({ id: "drive-2", originalName: "clip.mp4", title: "clip" }),
        track({ id: "drive-3", originalName: "notes.txt", title: "notes" }),
      ],
      truncated: true,
    });

    const summary = await copyDriveToTelegramFolder(
      "google-token",
      { id: "folder-1", title: "Albums" },
      target,
      "folder-1",
    );

    expect(summary).toEqual({
      total: 2,
      queued: 2,
      skipped: 0,
      failed: 0,
      truncated: true,
      empty: false,
    });
    expect(
      getUploadJobs().map((job) => ({
        fileName: job.fileName,
        target: job.driveToTelegram?.targetName,
        driveFileId: job.driveToTelegram?.driveFileId,
      })),
    ).toEqual([
      {
        fileName: "song.flac",
        target: "Saved Messages",
        driveFileId: "drive-1",
      },
      {
        fileName: "clip.mp4",
        target: "Saved Messages",
        driveFileId: "drive-2",
      },
    ]);
  });

  it("reports an empty folder without queueing anything", async () => {
    mocks.collectMock.mockResolvedValue({
      tracks: [
        track({ id: "drive-3", originalName: "notes.txt", title: "notes" }),
      ],
      truncated: false,
    });

    const summary = await copyDriveToTelegramFolder(
      "google-token",
      { id: "folder-1", title: "Empty" },
      target,
      "folder-1",
    );

    expect(summary.empty).toBe(true);
    expect(summary.total).toBe(0);
    expect(getUploadJobs()).toHaveLength(0);
  });

  it("skips files already queued for the same target and counts them as skipped", async () => {
    mocks.collectMock.mockResolvedValue({ tracks: [track()], truncated: false });
    await copyDriveToTelegramFolder(
      "google-token",
      { id: "folder-1", title: "Albums" },
      target,
      "folder-1",
    );
    expect(getUploadJobs()).toHaveLength(1);

    const summary = await copyDriveToTelegramFolder(
      "google-token",
      { id: "folder-1", title: "Albums" },
      target,
      "folder-1",
    );

    expect(summary).toMatchObject({ total: 1, queued: 0, skipped: 1 });
    expect(getUploadJobs()).toHaveLength(1);

    const otherTarget = await copyDriveToTelegramFolder(
      "google-token",
      { id: "folder-1", title: "Albums" },
      { peerId: "-1001", topicId: 7, targetName: "Music · Chill" },
      "folder-1",
    );
    expect(otherTarget).toMatchObject({ queued: 1, skipped: 0 });
    expect(getUploadJobs()).toHaveLength(2);
  });
});

describe("showDriveToTelegramFolderCopySummary", () => {
  const t = ((key: string) => key) as unknown as TFunction;

  it("shows the empty-folder notice clearly", () => {
    showDriveToTelegramFolderCopySummary(t, {
      total: 0,
      queued: 0,
      skipped: 0,
      failed: 0,
      truncated: false,
      empty: true,
    });
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      "drive_to_telegram.folder_empty",
    );
  });

  it("uses success for a clean run and error when some files failed", () => {
    showDriveToTelegramFolderCopySummary(t, {
      total: 2,
      queued: 2,
      skipped: 0,
      failed: 0,
      truncated: false,
      empty: false,
    });
    expect(mocks.showSuccessToast).toHaveBeenCalledWith(
      "drive_to_telegram.folder_summary",
    );

    mocks.showSuccessToast.mockReset();
    showDriveToTelegramFolderCopySummary(t, {
      total: 3,
      queued: 1,
      skipped: 1,
      failed: 1,
      truncated: false,
      empty: false,
    });
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      "drive_to_telegram.folder_summary",
    );
    expect(mocks.showSuccessToast).not.toHaveBeenCalled();
  });
});
