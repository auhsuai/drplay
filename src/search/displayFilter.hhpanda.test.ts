// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import type { DriveItem } from "../types";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  buildDisplayFilterEvaluation,
  filterDriveItemsByDisplayFilter,
} from "./displayFilter";
import type { CompiledFilter } from "./filters";

const INACTIVE: CompiledFilter = {
  language: "en",
  conditions: [],
  errors: [],
  input: "",
};

const HHPANDA_ROOT = {
  id: "hhpanda",
  name: "HHPanda",
  source: "hhpanda" as const,
};

const ITEMS: DriveItem[] = [
  {
    id: "hhpanda",
    title: "HHPanda",
    isFolder: true,
    sourceKind: "hhpanda",
    parentId: "__virtual_root__",
  },
  {
    id: "hhpanda:tien-nghich:tap-1",
    title: "Tập 1",
    isFolder: false,
    sourceKind: "hhpanda",
    parentId: "hhpanda-show:tien-nghich",
    trackInfo: {
      id: "hhpanda:tien-nghich:tap-1",
      title: "Tập 1",
      artist: "",
      streamUrl: "",
      source: "hhpanda",
      originalName: "Tập 1.mp4",
      mimeType: "video/mp4",
    },
  },
  {
    id: "drive-file",
    title: "song",
    isFolder: false,
    sourceKind: "google",
  },
];

beforeEach(() => {
  localStorage.clear();
});

describe("displayFilter hhpanda gate guard", () => {
  it("drops HHPanda items and roots when the gate is off, even with no active filter", () => {
    setHhpandaGateEnabled(false);
    const evaluation = buildDisplayFilterEvaluation(
      {
        accountId: "me@example.com",
        roots: [{ id: "root-A", name: "Root A" }, HHPANDA_ROOT],
        files: [],
        metadata: new Map(),
        playCounts: new Map(),
        recentTracks: new Map(),
        telegramTracks: [],
      },
      INACTIVE,
      { currentFolderId: "root-A" },
    );
    expect(evaluation.roots.map((root) => root.id)).toEqual(["root-A"]);
    const kept = filterDriveItemsByDisplayFilter(ITEMS, evaluation);
    expect(kept.map((item) => item.id)).toEqual(["drive-file"]);
  });

  it("keeps HHPanda items while the gate is on", () => {
    setHhpandaGateEnabled(true);
    const evaluation = buildDisplayFilterEvaluation(
      {
        accountId: "me@example.com",
        roots: [{ id: "root-A", name: "Root A" }, HHPANDA_ROOT],
        files: [],
        metadata: new Map(),
        playCounts: new Map(),
        recentTracks: new Map(),
        telegramTracks: [],
      },
      INACTIVE,
      { currentFolderId: "hhpanda" },
    );
    expect(evaluation.roots.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
    ]);
    const kept = filterDriveItemsByDisplayFilter(ITEMS, evaluation);
    expect(kept.map((item) => item.id)).toEqual([
      "hhpanda",
      "hhpanda:tien-nghich:tap-1",
      "drive-file",
    ]);
  });
});
