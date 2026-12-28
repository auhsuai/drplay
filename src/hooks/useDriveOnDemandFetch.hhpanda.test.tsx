// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { db } from "../db/db";
import { useDriveStore } from "../store/driveStore";
import { useDriveOnDemandFetch } from "./useDriveOnDemandFetch";
import {
  HHPANDA_ROOT_ID,
  hhpandaEpisodeId,
  hhpandaShowFolderId,
} from "../utils/hhpandaRoot";

vi.mock("../utils/apiClient", () => ({ fetchWithAuth: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

const baseState = {
  appRootFolder: null,
  rootFolders: [] as { id: string; name: string; source?: "hhpanda" }[],
  isHydrated: false,
  configError: null,
  configSync: null,
  currentFolderId: "",
  currentFolderName: "",
  folderHistory: [],
  sortOption: "name",
  isLoadingTracks: false,
  listingError: false,
  myDriveScroll: null,
};

beforeEach(async () => {
  await db.files.clear();
  localStorage.clear();
  useDriveStore.setState(baseState);
});

afterEach(async () => {
  await db.files.clear();
});

describe("useDriveOnDemandFetch hhpanda guards", () => {
  it.each([
    HHPANDA_ROOT_ID,
    hhpandaShowFolderId("tien-nghich"),
    hhpandaEpisodeId("tien-nghich", "tap-1"),
  ])(
    "never calls Drive or Dexie for synthetic hhpanda folder %s",
    async (folderId) => {
      const api = await import("../utils/apiClient");
      const mockedFetch = vi.mocked(api.fetchWithAuth);
      mockedFetch.mockClear();
      const whereSpy = vi.spyOn(db.files, "where");
      useDriveStore.setState({
        rootFolders: [{ id: "hhpanda", name: "HHPanda", source: "hhpanda" }],
        isLoadingTracks: true,
      });
      try {
        const view = renderHook(() => {
          useDriveOnDemandFetch({ currentFolderId: folderId, token: "tok" });
        });
        await waitFor(() => {
          expect(useDriveStore.getState().isLoadingTracks).toBe(false);
        });
        expect(mockedFetch).not.toHaveBeenCalled();
        expect(whereSpy).not.toHaveBeenCalled();
        view.unmount();
      } finally {
        whereSpy.mockRestore();
      }
    },
  );
});
