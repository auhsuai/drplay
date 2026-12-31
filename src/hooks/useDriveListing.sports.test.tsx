// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import type { SportsFixtureRow } from "../db/types";
import { useDriveListing } from "./useDriveListing";
import { useDriveStore } from "../store/driveStore";
import { useAuthStore } from "../store/authStore";
import { VIRTUAL_ROOT_ID } from "../utils/driveConstants";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { buildSportsRootFolder, SPORTS_ROOT_ID } from "../utils/sportsRoot";
import { setSportsSort } from "../utils/sportsSort";
import { SPORTS_SORT_KEY } from "../utils/storageKeys";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const NOW = new Date("2027-01-15T12:00:00Z").getTime();
const MIN = 60_000;

function row(
  id: string,
  overrides: Partial<SportsFixtureRow> = {},
): SportsFixtureRow {
  return {
    accountId: ACCOUNT,
    id,
    kickoff: NOW + 24 * 3_600_000,
    leagueKey: "epl",
    leagueName: "Premier League",
    countryCode: "gb-eng",
    competitionType: "league",
    homeTeam: `Home ${id}`,
    awayTeam: `Away ${id}`,
    title: `Match ${id}`,
    kickoffUtc: new Date(NOW + 24 * 3_600_000).toISOString(),
    status: "upcoming",
    sources: ["espn"],
    updatedAt: 1,
    ...overrides,
  };
}

function renderListing(folderId: string) {
  return renderHook(
    ({ id }: { id: string }) =>
      useDriveListing({
        currentFolderId: id,
        currentFolderName: "Thể thao",
        sortOption: "modifiedTime desc",
      }),
    { initialProps: { id: folderId } },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useDriveStore.setState({
      rootFolders: [{ id: "root-A", name: "Root A" }],
      folderHistory: [],
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  act(() => {
    useDriveStore.setState({ rootFolders: [], folderHistory: [] });
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("useDriveListing sports root", () => {
  it("shows the sports root beside HHPanda/STP only while the gate is on", async () => {
    const view = renderListing(VIRTUAL_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "root-A",
      ]);
    });

    act(() => {
      setHhpandaGateEnabled(true);
    });
    await waitFor(() => {
      expect(
        view.result.current.items.map((item) => item.id).sort(),
      ).toEqual(
        ["hhpanda", "root-A", "sports", "sieutamphim", "source3"].sort(),
      );
    });
    const sports = view.result.current.items.find(
      (item) => item.id === SPORTS_ROOT_ID,
    );
    expect(sports).toMatchObject({
      title: "Thể thao",
      isFolder: true,
      sourceKind: "sports",
      parentId: VIRTUAL_ROOT_ID,
    });

    act(() => {
      setHhpandaGateEnabled(false);
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "root-A",
      ]);
    });
    view.unmount();
  });

  it("lists cached matches flat for the active account, hides expired finished and keeps others", async () => {
    setHhpandaGateEnabled(true);
    await db.sportsFixtures.bulkPut([
      row("upcoming", { title: "A upcoming" }),
      row("live", { status: "live", kickoff: NOW - 30 * MIN, title: "B live" }),
      row("halftime", {
        status: "halftime",
        kickoff: NOW - 50 * MIN,
        title: "C halftime",
      }),
      row("finished-recent", {
        status: "finished",
        kickoff: NOW - 2 * 3_600_000,
        title: "D recent",
        finishedAt: NOW - 10 * MIN,
      }),
      row("finished-old", {
        status: "finished",
        kickoff: NOW - 3 * 3_600_000,
        title: "E old",
        finishedAt: NOW - 31 * MIN,
      }),
      row("other-account", { accountId: "other@example.com" }),
    ]);

    const view = renderListing(SPORTS_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
      expect(view.result.current.items.length).toBeGreaterThan(0);
    });
    const ids = view.result.current.items.map((item) => item.id);
    expect(ids).not.toContain("sports-match:finished-old");
    expect(ids).not.toContain("sports-match:other-account");
    expect(ids.sort()).toEqual(
      [
        "sports-match:halftime",
        "sports-match:live",
        "sports-match:finished-recent",
        "sports-match:upcoming",
      ].sort(),
    );
    const item = view.result.current.items.find(
      (entry) => entry.id === "sports-match:live",
    );
    expect(item).toMatchObject({
      title: "B live",
      isFolder: false,
      sourceKind: "sports",
      parentId: SPORTS_ROOT_ID,
    });
    expect(item?.sportsMatch?.status).toBe("live");
    expect(item?.trackInfo).toBeUndefined();
    expect(item?.capabilities).toEqual({
      canDownload: false,
      canEdit: false,
      canAddChildren: false,
      canDelete: false,
    });
    view.unmount();
  });

  it("sorts by time by default, honors the persisted key and reacts to changes", async () => {
    setHhpandaGateEnabled(true);
    await db.sportsFixtures.bulkPut([
      row("third", {
        title: "Zulu vs Alpha",
        leagueName: "Premier League",
        kickoff: NOW + 3 * 3_600_000,
        kickoffUtc: new Date(NOW + 3 * 3_600_000).toISOString(),
      }),
      row("first", {
        title: "Bravo vs Charlie",
        leagueName: "La Liga",
        kickoff: NOW + 1 * 3_600_000,
        kickoffUtc: new Date(NOW + 1 * 3_600_000).toISOString(),
      }),
      row("second", {
        title: "Alpha vs Beta",
        leagueName: "Bundesliga",
        kickoff: NOW + 2 * 3_600_000,
        kickoffUtc: new Date(NOW + 2 * 3_600_000).toISOString(),
      }),
    ]);

    const view = renderListing(SPORTS_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "sports-match:first",
        "sports-match:second",
        "sports-match:third",
      ]);
    });
    expect(localStorage.getItem(SPORTS_SORT_KEY)).toBeNull();

    act(() => {
      setSportsSort("name");
    });
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "sports-match:second",
        "sports-match:first",
        "sports-match:third",
      ]);
    });
    expect(localStorage.getItem(SPORTS_SORT_KEY)).toBe("name");
    view.unmount();

    // Reopen with the persisted "league" preference.
    localStorage.setItem(SPORTS_SORT_KEY, "league");
    const reopened = renderListing(SPORTS_ROOT_ID);
    await waitFor(() => {
      expect(reopened.result.current.items.map((item) => item.id)).toEqual([
        "sports-match:second",
        "sports-match:first",
        "sports-match:third",
      ]);
    });
    reopened.unmount();
  });

  it("renders empty and never queries Drive for synthetic match/source detail ids", async () => {
    setHhpandaGateEnabled(true);
    const view = renderListing("sports-match:abc123");
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);
    expect(view.result.current.dbFiles).toEqual([]);
    view.unmount();

    const sourceView = renderListing("sports-src:abc123:abc123:footybite:ff");
    await waitFor(() => {
      expect(sourceView.result.current.isListingPending).toBe(false);
    });
    expect(sourceView.result.current.items).toEqual([]);
    sourceView.unmount();
  });

  it("hides all sports rows when the gate is off, even at the sports folder id", async () => {
    await db.sportsFixtures.put(row("m1"));
    const view = renderListing(SPORTS_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.isListingPending).toBe(false);
    });
    expect(view.result.current.items).toEqual([]);
    view.unmount();
  });

  it("re-sorts cached rows when the live query settles after a root build", async () => {
    setHhpandaGateEnabled(true);
    await db.sportsFixtures.put(row("only", { title: "Only match" }));
    act(() => {
      useDriveStore.setState({ rootFolders: [buildSportsRootFolder()] });
    });
    const view = renderListing(SPORTS_ROOT_ID);
    await waitFor(() => {
      expect(view.result.current.items.map((item) => item.id)).toEqual([
        "sports-match:only",
      ]);
    });
    view.unmount();
  });
});
