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

describe("SongCard HHPanda new-episode badges", () => {
  it("shows the new count badge on an HHPanda show folder row", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "hhpanda-show:tien-nghich",
          title: "Tiên Nghịch",
          isFolder: true,
          sourceKind: "hhpanda",
          trackInfo: undefined,
          hhpandaNewCount: 3,
        })}
      />,
    );
    expect(screen.getByTestId("hhpanda-show-new-badge").textContent).toBe(
      "hhpanda.badge.new_count",
    );
  });

  it("omits the count badge when there are no new episodes", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "hhpanda-show:tien-nghich",
          title: "Tiên Nghịch",
          isFolder: true,
          sourceKind: "hhpanda",
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.queryByTestId("hhpanda-show-new-badge")).toBeNull();
  });

  it("shows the 'new' badge on an HHPanda episode row flagged isNew", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "hhpanda:tien-nghich:tap-174",
          title: "Tập 174",
          sourceKind: "hhpanda",
          trackInfo: {
            id: "hhpanda:tien-nghich:tap-174",
            title: "Tập 174",
            artist: "Vietsub",
            streamUrl: "",
            source: "hhpanda",
            originalName: "Tập 174.mp4",
            hhpanda: {
              slug: "tien-nghich",
              ep: "tap-174",
              sources: [{ sv: 1, postId: "59", href: "h" }],
              isNew: true,
            },
          },
        })}
      />,
    );
    expect(screen.getByTestId("hhpanda-episode-new-badge").textContent).toBe(
      "hhpanda.badge.new_episode",
    );
  });

  it("does not show the episode badge when isNew is absent", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "hhpanda:tien-nghich:tap-174",
          title: "Tập 174",
          sourceKind: "hhpanda",
          trackInfo: {
            id: "hhpanda:tien-nghich:tap-174",
            title: "Tập 174",
            artist: "Vietsub",
            streamUrl: "",
            source: "hhpanda",
            originalName: "Tập 174.mp4",
            hhpanda: {
              slug: "tien-nghich",
              ep: "tap-174",
              sources: [{ sv: 1, postId: "59", href: "h" }],
            },
          },
        })}
      />,
    );
    expect(screen.queryByTestId("hhpanda-episode-new-badge")).toBeNull();
  });
});
