import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../../types";

const expandSelectionToPlanMock = vi.hoisted(() => vi.fn());
const expandTelegramSelectionToPlanMock = vi.hoisted(() => vi.fn());

vi.mock("../../utils/folderDownload", () => ({
  expandSelectionToPlan: expandSelectionToPlanMock,
  expandTelegramSelectionToPlan: expandTelegramSelectionToPlanMock,
}));

import { buildSelectionPlan } from "./selectionPlan";
import { hasDriveItems } from "./bulkDownloadModel";

const emptyPlan = {
  files: [],
  skipped: [],
  unavailable: [],
  roots: [],
  truncated: false,
  totalBytes: 0,
  totalFiles: 0,
};

const hhpandaEpisode: DriveItem = {
  id: "hhpanda:tien-nghich:tap-1",
  title: "Tập 1",
  isFolder: false,
  sourceKind: "hhpanda",
  trackInfo: {
    id: "hhpanda:tien-nghich:tap-1",
    title: "Tập 1",
    artist: "",
    streamUrl: "",
    source: "hhpanda",
    originalName: "Tập 1.mp4",
  },
};

const hhpandaFolder: DriveItem = {
  id: "hhpanda-show:tien-nghich",
  title: "Tiên Nghịch",
  isFolder: true,
  sourceKind: "hhpanda",
};

beforeEach(() => {
  vi.clearAllMocks();
  expandTelegramSelectionToPlanMock.mockReturnValue(emptyPlan);
  expandSelectionToPlanMock.mockResolvedValue(emptyPlan);
});

describe("bulk download HHPanda guard", () => {
  it("treats HHPanda items as non-Drive and never expands them via the Drive API", async () => {
    expect(hasDriveItems([hhpandaEpisode])).toBe(false);
    expect(hasDriveItems([hhpandaFolder])).toBe(false);
    expect(
      hasDriveItems([hhpandaFolder, { id: "d1", title: "x", isFolder: false }]),
    ).toBe(true);

    await buildSelectionPlan(
      [hhpandaFolder, hhpandaEpisode],
      "tok",
      new AbortController().signal,
    );

    expect(expandSelectionToPlanMock).not.toHaveBeenCalled();
    expect(expandTelegramSelectionToPlanMock).toHaveBeenCalledWith([]);
  });
});
