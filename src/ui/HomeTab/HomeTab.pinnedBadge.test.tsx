// @vitest-environment jsdom
import { baseProps, __hoisted } from "./testUtils";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
const { mocks } = __hoisted();

describe("HomeTab pinned folder badge (Jump Back In)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([
      { id: "folder-1", name: "Pinned Folder", count: 3, lastVisited: 100 },
      { id: "folder-2", name: "Plain Folder", count: 1, lastVisited: 50 },
    ]);
    mocks.dbFilesToArray.mockResolvedValue([]);
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the Pin badge only on the pinned RecentFolderCard", async () => {
    mocks.pinnedIds = new Set(["folder-1"]);
    render(<HomeTab {...baseProps()} />);

    expect(await screen.findByText("Pinned Folder")).toBeTruthy();
    const pinnedCard = screen
      .getByText("Pinned Folder")
      .closest<HTMLElement>('[role="button"]');
    const plainCard = screen
      .getByText("Plain Folder")
      .closest<HTMLElement>('[role="button"]');
    if (pinnedCard === null || plainCard === null) {
      throw new Error("expected folder cards");
    }
    expect(within(pinnedCard).getByTestId("pin-badge")).toBeTruthy();
    expect(within(plainCard).queryByTestId("pin-badge")).toBeNull();
  });
});
