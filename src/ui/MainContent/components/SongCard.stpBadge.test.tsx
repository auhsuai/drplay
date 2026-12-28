// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { SongCard } from "./SongCard";

beforeEach(() => {
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue({
    title: "Never",
    artist: null,
    duration: 0,
    size: 0,
    pictureData: null,
    pictureFormat: undefined,
    outcome: "unsupported",
  } as never);
});

afterEach(() => {
  cleanup();
});

describe("SongCard SieuTamPhim new-episode badges", () => {
  it("shows the new count badge on a SieuTamPhim show folder row", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "stp-show:show-a",
          title: "Show A",
          isFolder: true,
          sourceKind: "sieutamphim",
          trackInfo: undefined,
          stpNewCount: 3,
        })}
      />,
    );
    expect(screen.getByTestId("stp-show-new-badge").textContent).toBe(
      "stp.badge.new_count",
    );
    expect(screen.queryByTestId("hhpanda-show-new-badge")).toBeNull();
  });

  it("omits the count badge when there are no new episodes", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "stp-show:show-a",
          title: "Show A",
          isFolder: true,
          sourceKind: "sieutamphim",
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.queryByTestId("stp-show-new-badge")).toBeNull();
  });

  it("shows the 'new' badge on an STP episode row flagged isNew", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "stp:show-a:2",
          title: "Tập 2",
          sourceKind: "sieutamphim",
          trackInfo: {
            id: "stp:show-a:2",
            title: "Tập 2",
            artist: "hx",
            streamUrl: "",
            source: "sieutamphim",
            originalName: "Tập 2.mp4",
            stp: {
              slug: "show-a",
              ep: "2",
              servers: ["hx"],
              hasHx: true,
              hasKp: false,
              isNew: true,
            },
          },
        })}
      />,
    );
    expect(screen.getByTestId("stp-episode-new-badge").textContent).toBe(
      "stp.badge.new_episode",
    );
    expect(screen.queryByTestId("hhpanda-episode-new-badge")).toBeNull();
  });

  it("does not show the episode badge when isNew is absent", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "stp:show-a:2",
          title: "Tập 2",
          sourceKind: "sieutamphim",
          trackInfo: {
            id: "stp:show-a:2",
            title: "Tập 2",
            artist: "hx",
            streamUrl: "",
            source: "sieutamphim",
            originalName: "Tập 2.mp4",
            stp: {
              slug: "show-a",
              ep: "2",
              servers: ["hx"],
              hasHx: true,
              hasKp: false,
            },
          },
        })}
      />,
    );
    expect(screen.queryByTestId("stp-episode-new-badge")).toBeNull();
  });
});
