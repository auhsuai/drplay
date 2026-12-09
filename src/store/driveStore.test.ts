import { describe, it, expect, vi } from "vitest";
import {
  myDriveScopeKey,
  useDriveStore,
  viewScrollScope,
  VIEW_SCROLL_IDS,
} from "./driveStore";

// Regression for the My Drive empty-state flash (RC-B): the store used to
// initialize isLoadingTracks=false, so the first render of MainContent showed
// the "no audio" empty state for one frame before useDriveExplorer flipped
// loading on. The store must start loading=true so the skeleton renders from
// the very first commit.
describe("driveStore isLoadingTracks initial contract", () => {
  it("ships with isLoadingTracks = true (skeleton from the first render, no empty-state flash)", async () => {
    // The store is a module singleton; a fresh module instance via
    // resetModules exposes the true shipped initial value regardless of what
    // earlier tests in this file set.
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().isLoadingTracks).toBe(true);
  });

  it("setIsLoadingTracks(false) turns loading off once data has arrived", () => {
    useDriveStore.setState({ isLoadingTracks: true });
    useDriveStore.getState().setIsLoadingTracks(false);
    expect(useDriveStore.getState().isLoadingTracks).toBe(false);
  });
});

describe("driveStore listingError contract", () => {
  it("ships with listingError = false (no failed listing yet)", async () => {
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().listingError).toBe(false);
  });

  it("setListingError toggles the flag the empty branch reads", () => {
    useDriveStore.getState().setListingError(true);
    expect(useDriveStore.getState().listingError).toBe(true);
    useDriveStore.getState().setListingError(false);
    expect(useDriveStore.getState().listingError).toBe(false);
  });
});

describe("driveStore My Drive restore record contract", () => {
  it("ships with myDriveScroll = null (fresh session starts at the top)", async () => {
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().myDriveScroll).toBeNull();
  });

  it("setMyDriveScroll stores the record and accepts an updater", () => {
    useDriveStore.setState({ myDriveScroll: null });
    useDriveStore.getState().setMyDriveScroll({
      scope: "me@example.com|root",
      page: 2,
      sortOption: "name",
      searchQuery: "",
      offset: 640,
      snapshot: [],
    });
    expect(useDriveStore.getState().myDriveScroll).toEqual({
      scope: "me@example.com|root",
      page: 2,
      sortOption: "name",
      searchQuery: "",
      offset: 640,
      snapshot: [],
    });

    useDriveStore
      .getState()
      .setMyDriveScroll((prev) =>
        prev === null ? null : { ...prev, offset: 0 },
      );
    expect(useDriveStore.getState().myDriveScroll?.offset).toBe(0);

    useDriveStore.getState().setMyDriveScroll(null);
    expect(useDriveStore.getState().myDriveScroll).toBeNull();
  });

  it("myDriveScopeKey separates accounts that share a folder id", () => {
    expect(myDriveScopeKey("a@example.com", "root")).not.toBe(
      myDriveScopeKey("b@example.com", "root"),
    );
    expect(myDriveScopeKey("a@example.com", "root")).toBe(
      myDriveScopeKey("a@example.com", "root"),
    );
    expect(myDriveScopeKey("a@example.com", "root")).not.toBe(
      myDriveScopeKey("a@example.com", "folder-1"),
    );
  });
});

describe("driveStore viewScroll contract (tab views other than My Drive)", () => {
  it("ships with viewScroll = {} (nothing recorded yet)", async () => {
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().viewScroll).toEqual({});
  });

  it("setViewScroll stores a record under its scope and removes it on null", () => {
    useDriveStore.setState({ viewScroll: {} });
    const scope = viewScrollScope(VIEW_SCROLL_IDS.likedSongs, "a@example.com");
    useDriveStore.getState().setViewScroll(scope, {
      scope,
      offset: 640,
      snapshot: [],
    });
    expect(useDriveStore.getState().viewScroll[scope]?.offset).toBe(640);

    useDriveStore.getState().setViewScroll(scope, null);
    expect(useDriveStore.getState().viewScroll[scope]).toBeUndefined();
  });

  it("keeps one entry per view: writing one scope never disturbs another", () => {
    useDriveStore.setState({ viewScroll: {} });
    const liked = viewScrollScope(VIEW_SCROLL_IDS.likedSongs, "a@example.com");
    const settings = viewScrollScope(VIEW_SCROLL_IDS.settings, "a@example.com");
    const playlistA = viewScrollScope(
      `${VIEW_SCROLL_IDS.playlistPrefix}pl-a`,
      "a@example.com",
    );

    useDriveStore.getState().setViewScroll(liked, {
      scope: liked,
      offset: 100,
      snapshot: [],
    });
    useDriveStore.getState().setViewScroll(settings, {
      scope: settings,
      offset: 200,
      snapshot: [],
    });
    useDriveStore.getState().setViewScroll(playlistA, {
      scope: playlistA,
      offset: 300,
      snapshot: [],
    });

    useDriveStore.getState().setViewScroll(settings, null);

    const state = useDriveStore.getState().viewScroll;
    expect(state[liked]?.offset).toBe(100);
    expect(state[settings]).toBeUndefined();
    expect(state[playlistA]?.offset).toBe(300);
  });

  it("viewScrollScope separates accounts and views (no cross-restore)", () => {
    const aLiked = viewScrollScope(VIEW_SCROLL_IDS.likedSongs, "a@example.com");
    const bLiked = viewScrollScope(VIEW_SCROLL_IDS.likedSongs, "b@example.com");
    const aSettings = viewScrollScope(
      VIEW_SCROLL_IDS.settings,
      "a@example.com",
    );
    const aPlaylistA = viewScrollScope(
      `${VIEW_SCROLL_IDS.playlistPrefix}pl-a`,
      "a@example.com",
    );
    const aPlaylistB = viewScrollScope(
      `${VIEW_SCROLL_IDS.playlistPrefix}pl-b`,
      "a@example.com",
    );

    const all = [aLiked, bLiked, aSettings, aPlaylistA, aPlaylistB];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("driveStore rootFolders contract", () => {
  it("ships with rootFolders = [] (no configured roots / legacy install)", async () => {
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().rootFolders).toEqual([]);
  });

  // Fresh-install default: My Drive opens sorted by Date modified, newest
  // first. Existing users are unaffected — useDriveInit restores the saved
  // drplay_sort_option from LS over this default.
  it("ships with sortOption = 'modifiedTime desc' (date-modified, newest first)", async () => {
    vi.resetModules();
    const { useDriveStore: freshStore } = await import("./driveStore");
    expect(freshStore.getState().sortOption).toBe("modifiedTime desc");
  });

  it("setRootFolders stores the ordered list as given", () => {
    useDriveStore.setState({ rootFolders: [] });
    useDriveStore.getState().setRootFolders([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
    expect(useDriveStore.getState().rootFolders).toEqual([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
  });

  it("setRootFolders([]) resets to the empty configuration", () => {
    useDriveStore.setState({ rootFolders: [{ id: "a", name: "A" }] });
    useDriveStore.getState().setRootFolders([]);
    expect(useDriveStore.getState().rootFolders).toEqual([]);
  });

  it("does not touch any other state field", () => {
    useDriveStore.setState({
      appRootFolder: "root-x",
      isHydrated: true,
      currentFolderId: "folder-1",
      currentFolderName: "Folder 1",
      folderHistory: [{ id: "folder-1", name: "Folder 1" }],
      sortOption: "modifiedTime desc",
      isLoadingTracks: false,
    });
    useDriveStore.getState().setRootFolders([{ id: "a", name: "A" }]);
    const state = useDriveStore.getState();
    expect(state.appRootFolder).toBe("root-x");
    expect(state.isHydrated).toBe(true);
    expect(state.currentFolderId).toBe("folder-1");
    expect(state.currentFolderName).toBe("Folder 1");
    expect(state.folderHistory).toEqual([{ id: "folder-1", name: "Folder 1" }]);
    expect(state.sortOption).toBe("modifiedTime desc");
    expect(state.isLoadingTracks).toBe(false);
  });
});
