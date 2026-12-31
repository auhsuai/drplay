// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSource3RootFolder,
  isSource3Item,
  isSource3Root,
  isSource3SyntheticId,
  isSource3Track,
  parseSource3EpisodeId,
  parseSource3ServerFolderId,
  parseSource3ShowFolderId,
  SOURCE3_ROOT_ID,
  SOURCE3_ROOT_NAME,
  SOURCE3_ROOT_SOURCE,
  source3EpisodeId,
  source3ServerFolderId,
  source3ShowFolderId,
} from "./source3Root";
import {
  isHhpandaItem,
  isHhpandaSyntheticId,
  isHhpandaTrack,
  sanitizeHhpandaHistory,
  withHhpandaRoot,
} from "./hhpandaRoot";
import {
  isRootAllowedByHhpandaGate,
  setHhpandaGateEnabled,
} from "./hhpandaGate";
import type { RootFolder } from "./rootFolders";

const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const GOOGLE_ROOT: RootFolder = { id: "root-A", name: "Root A" };

beforeEach(() => {
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

describe("source3 virtual root helpers", () => {
  it("builds the synthetic root with shared gate source and read-only capabilities", () => {
    const root = buildSource3RootFolder();
    expect(root).toEqual({
      id: SOURCE3_ROOT_ID,
      name: SOURCE3_ROOT_NAME,
      source: SOURCE3_ROOT_SOURCE,
      capabilities: {
        canDownload: false,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
    });
    expect(SOURCE3_ROOT_ID).toBe("source3");
    expect(SOURCE3_ROOT_NAME).toBe("Video source 3");
    expect(isSource3Root(root)).toBe(true);
    expect(isSource3Root(GOOGLE_ROOT)).toBe(false);
  });

  it("round-trips show/server/episode synthetic ids and rejects junk", () => {
    const showFolder = source3ShowFolderId(SHOW_ID);
    expect(showFolder).toBe(`source3-show:${SHOW_ID}`);
    expect(parseSource3ShowFolderId(showFolder)).toBe(SHOW_ID);
    expect(parseSource3ShowFolderId("source3-show:bad")).toBeNull();

    const serverFolder = source3ServerFolderId(SHOW_ID, "kk:long-tieng");
    expect(serverFolder).toBe(`source3-server:${SHOW_ID}:kk:long-tieng`);
    expect(parseSource3ServerFolderId(serverFolder)).toEqual({
      showId: SHOW_ID,
      serverKey: "kk:long-tieng",
    });
    expect(parseSource3ServerFolderId(`source3-server:bad:kk:vietsub`)).toBeNull();

    const episodeSynthetic = source3EpisodeId(SHOW_ID, EPISODE_ID);
    expect(episodeSynthetic).toBe(`source3:${SHOW_ID}:${EPISODE_ID}`);
    expect(parseSource3EpisodeId(episodeSynthetic)).toEqual({
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
    });
    expect(parseSource3EpisodeId(`source3:${SHOW_ID}:bad`)).toBeNull();
  });

  it("recognizes every source3 synthetic id/track/item and rejects foreign ids", () => {
    expect(isSource3SyntheticId("source3")).toBe(true);
    expect(isSource3SyntheticId(source3ShowFolderId(SHOW_ID))).toBe(true);
    expect(
      isSource3SyntheticId(source3ServerFolderId(SHOW_ID, "kk:vietsub")),
    ).toBe(true);
    expect(
      isSource3SyntheticId(source3EpisodeId(SHOW_ID, EPISODE_ID)),
    ).toBe(true);
    expect(isSource3SyntheticId("drive_123")).toBe(false);
    expect(isSource3SyntheticId("")).toBe(false);

    const track = {
      id: source3EpisodeId(SHOW_ID, EPISODE_ID),
      source: "source3" as const,
      source3: {
        showId: SHOW_ID,
        episodeId: EPISODE_ID,
        epKey: "11",
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
      },
    };
    expect(isSource3Track(track)).toBe(true);
    expect(isHhpandaTrack(track)).toBe(true);
    expect(isHhpandaSyntheticId(track.id)).toBe(true);
    expect(
      isSource3Item({
        id: source3ShowFolderId(SHOW_ID),
        sourceKind: "source3",
      }),
    ).toBe(true);
    expect(isHhpandaItem({ id: "x", sourceKind: "source3" })).toBe(true);
    expect(isSource3Track({ id: "drive-1", source: "google" })).toBe(false);
    expect(isSource3Item({ id: "drive-1", sourceKind: "google" })).toBe(false);
    expect(sanitizeHhpandaHistory([{ id: track.id, name: "Tập 11" }])).toEqual(
      [],
    );
  });

  it("injects source3 root only while the shared gate is on and strips it", () => {
    expect(isRootAllowedByHhpandaGate({ source: "source3" })).toBe(false);
    setHhpandaGateEnabled(true);
    expect(isRootAllowedByHhpandaGate({ source: "source3" })).toBe(true);

    const roots = withHhpandaRoot([GOOGLE_ROOT], true);
    expect(roots.map((root) => root.id)).toEqual([
      "root-A",
      "hhpanda",
      "sieutamphim",
      "sports",
      "source3",
    ]);
    const saved = withHhpandaRoot(
      [
        GOOGLE_ROOT,
        { id: "source3", name: "stale", source: "source3" },
      ],
      false,
    );
    expect(saved).toEqual([GOOGLE_ROOT]);
  });
});
