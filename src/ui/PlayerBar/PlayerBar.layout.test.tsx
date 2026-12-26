// @vitest-environment jsdom
import {
  makeTrack,
  renderPlayer,
  contentRow,
  __hoisted,
} from "./playerBarTestUtils";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
import { usePlayerStore } from "../../store/playerStore";
const { loaderIcon, pauseIcon, fakeController } = __hoisted();

describe("PlayerBar buffering display identity (R2.1 — stale-track misattribution)", () => {
  // R2.3: the error/ended/play identity cases moved to
  // usePlayerPlaybackPolicy.test.ts together with the policy they guard; this
  // component keeps the identity filter on its display-only buffering
  // subscription.
  // Window under test: the store already points at the new track (B,
  // "track-1") while the engine is still finishing the old one (A,
  // "stale-track"). A's buffering must not spin B's loader.
  const stalePayload = { trackId: "stale-track", attempt: 1 };

  beforeEach(() => {
    loaderIcon.mockClear();
    pauseIcon.mockClear();
    usePlayerStore.setState({
      currentTrack: makeTrack(),
      isPlaying: true,
      brokenTrackIds: [],
      errorInfo: null,
    });
  });

  afterEach(() => {
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      brokenTrackIds: [],
      errorInfo: null,
      playMode: "normal",
    });
  });

  it("buffering of another track: never flips the current spinner", () => {
    renderPlayer({ isPlaying: true });

    act(() => {
      fakeController._emit("buffering", { isBuffering: true, ...stalePayload });
    });

    expect(loaderIcon).not.toHaveBeenCalled();
  });

  it("buffering of the current track: still promotes the spinner", () => {
    renderPlayer({ isPlaying: true });

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
  });

  // UPDATED CONTRACT (U2 + engine pause/stall fix): the transport spinner
  // follows the ENGINE's signal — the single source of truth for "the engine
  // is waiting" (its startup loader is up for the whole load window, until
  // the playback chain is confirmed). The engine never raises it while the
  // user paused (src/lib/mpvAudio.pauseStall.test.ts), so a paused track
  // shows the Pause icon, never a spinner.
  it("the engine's buffering signal alone spins (the engine is the only truth)", () => {
    renderPlayer({ isPlaying: false });

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
    expect(pauseIcon).not.toHaveBeenCalled();
  });

  it("a buffering engine never shows the Pause icon (playback is not confirmed yet)", () => {
    renderPlayer({ isPlaying: true });
    // The first render (before the engine reported anything) may still show
    // the Pause icon; what matters is that the buffering signal takes over.
    pauseIcon.mockClear();

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
    expect(pauseIcon).not.toHaveBeenCalled();
  });
});

describe("PlayerBar 3-column layout (playerbar-3-column-layout)", () => {
  it("T1: the content ROW is the 3-column grid and the bar root has no top border", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const rootClasses = root.className.split(" ");
    const rowClasses = contentRow(root).className.split(" ");

    // Row 2 owns the three columns; row 1 is the seek read-out line above it.
    expect(rowClasses).toContain("grid");
    expect(rowClasses).toContain("grid-cols-[1fr_auto_1fr]");
    expect(rootClasses).not.toContain("border-t");
    expect(rootClasses).not.toContain("border-gray-200");
    expect(rootClasses).not.toContain("dark:border-white/10");
    expect(rootClasses).toContain("px-4");
    expect(rootClasses).toContain("flex-col");
    expect(rootClasses).not.toContain("justify-between");
  });

  it("T2: TransportControls is a 3-cell grid — Play is the middle (index 1) of exactly 3 cells", () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const prev = screen.getByRole("button", { name: en.player.prev });
    const next = screen.getByRole("button", { name: en.player.next });
    const mode = screen.getByRole("button", { name: en.player.play_mode });

    const transport = play.parentElement as HTMLElement;
    expect(transport.className).toContain("grid-cols-[1fr_auto_1fr]");
    expect(transport.children).toHaveLength(3);
    expect(transport.children[1]).toBe(play);
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;
    // Cell 0 = [breakpoint placeholder][Like wrapper][prev];
    // cell 2 = [next][mode][audio duration slot]. Both side cells are equal
    // 1fr tracks: the right one's duration width is mirrored by empty space
    // on the left, so Play stays dead centre.
    expect(leftCell.lastElementChild).toBe(prev);
    expect(rightCell.children).toHaveLength(3);
    expect(rightCell.children[0]).toBe(next);
    expect((rightCell.children[1] as HTMLElement).contains(mode)).toBe(true);
    expect(rightCell.children[2]).toBe(
      screen.getByTestId("playerbar-time-display"),
    );
  });

  it("T3: the content row keeps exactly 3 children mapped to the columns in order (TrackInfo | Play | Utilities)", () => {
    const { container } = renderPlayer();
    const row = contentRow(container.firstElementChild as HTMLElement);
    const play = screen.getByRole("button", { name: en.player.play });
    const more = screen.getByTestId("playerbar-more-menu");

    // 3 columns => the row itself must own them as a grid.
    expect(row.className).toContain("grid");
    expect(row.children).toHaveLength(3);
    const leftColumn = row.children[0] as HTMLElement;
    const middleColumn = row.children[1] as HTMLElement;
    const rightColumn = row.children[2] as HTMLElement;
    expect(leftColumn.contains(screen.getByText("Song"))).toBe(true);
    expect(middleColumn.contains(play)).toBe(true);
    expect(rightColumn.contains(more)).toBe(true);
  });

  it("T4: TrackInfo and VolumeSlider roots drop the old w-[30%] columns (grid tracks own the widths)", () => {
    renderPlayer();
    const trackInfoRoot = (
      screen.getByText("Song").closest('[role="button"]') as HTMLElement
    ).parentElement as HTMLElement;
    // The volume root is the VolumeSlider wrapper: rail → icon group → root.
    const volumeRoot = screen.getByTestId("volume-bar").parentElement
      ?.parentElement as HTMLElement;

    // Sanity: the climb landed on the real column roots before asserting widths.
    expect(trackInfoRoot.className).toContain("justify-start");
    expect(volumeRoot.className).toContain("justify-end");
    expect(trackInfoRoot.className).not.toContain("w-[30%]");
    expect(volumeRoot.className).not.toContain("w-[30%]");
  });
});

describe("PlayerBar refinements v4 (playerbar-refinements-v4)", () => {
  it("T8: play-mode button sits AFTER next inside the transport, not in the utility cluster", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const play = screen.getByRole("button", { name: en.player.play });
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    const next = screen.getByRole("button", { name: en.player.next });

    const transport = play.parentElement as HTMLElement;
    expect(transport.contains(mode)).toBe(true);
    expect(utilityCluster.contains(mode)).toBe(false);

    const rightCell = transport.children[2] as HTMLElement;
    const order = Array.from(rightCell.querySelectorAll<HTMLElement>("button"));
    expect(order.indexOf(next)).toBeLessThan(order.indexOf(mode));
  });

  it("T9: Like moves into the transport's left cell — no TrackInfo gap-2/ml-4 group", async () => {
    renderPlayer();
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    const wrapper = heart.parentElement as HTMLElement;
    const leftCell = wrapper.parentElement as HTMLElement;
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;

    expect(leftCell).toBe(transport.children[0]);
    expect(wrapper.className.split(" ")).toContain("w-10");
    expect(wrapper.className.split(" ")).toContain("h-10");
    expect(wrapper.className.split(" ")).toContain("hidden");
    expect(wrapper.className.split(" ")).toContain("lg:flex");
    expect(wrapper.className.split(" ")).not.toContain("ml-4");
    expect(wrapper.className.split(" ")).not.toContain("gap-2");
    // Both side cells use the same gap utilities, so Like→Prev gets the same
    // 24px gap as Next→Mode (0.75rem at base, 1.5rem at sm+).
    for (const cell of [leftCell, transport.children[2] as HTMLElement]) {
      expect(cell.className.split(" ")).toContain("gap-3");
      expect(cell.className.split(" ")).toContain("sm:gap-6");
    }
    expect(wrapper.contains(screen.getByTestId("playerbar-more-menu"))).toBe(
      false,
    );
  });

  it("T10: PlayerBar volume rail is 125px (w-[125px], no w-24/w-32) so the icon cluster hugs the right edge", () => {
    renderPlayer();
    const bar = screen.getByTestId("volume-bar");
    expect(bar.className).toContain("w-[125px]");
    expect(bar.className).not.toContain("w-24");
    expect(bar.className).not.toContain("w-32");
  });
});

describe("PlayerBar right cluster (playerbar-right-cluster)", () => {
  it("orders the utilities: volume → more (queue action lives inside the menu)", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    const rail = screen.getByTestId("volume-bar");
    const more = screen.getByTestId("playerbar-more-menu");

    expect(utilityCluster.children).toHaveLength(2);
    expect(utilityCluster.firstElementChild?.contains(rail)).toBe(true);
    const nodes = Array.from(
      utilityCluster.querySelectorAll("button, [data-testid='volume-bar']"),
    );
    expect(nodes.indexOf(rail)).toBeLessThan(nodes.indexOf(more));
    expect(utilityCluster.lastElementChild?.contains(more)).toBe(true);
    // The play-mode button lives in the centre transport group.
    expect(utilityCluster.contains(mode)).toBe(false);
    // No standalone queue button anywhere in the bar.
    expect(screen.queryByRole("button", { name: en.queue.open })).toBeNull();
  });

  it("tightens the icon↔rail gap to 8px while the outer cluster keeps its 16px", () => {
    renderPlayer();
    const rail = screen.getByTestId("volume-bar");
    const iconGroup = rail.parentElement as HTMLElement;
    const outer = iconGroup.parentElement as HTMLElement;

    expect(iconGroup.className.split(" ")).toContain("gap-2");
    expect(iconGroup.className.split(" ")).not.toContain("gap-4");
    expect(outer.className.split(" ")).toContain("gap-4");
  });

  it("keeps the MoreMenu outside the volume icon group (direct sibling, outermost)", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const rail = screen.getByTestId("volume-bar");
    const iconGroup = rail.parentElement as HTMLElement;
    const more = screen.getByTestId("playerbar-more-menu");
    const moreWrapper = more.parentElement as HTMLElement;

    expect(iconGroup.contains(more)).toBe(false);
    expect(moreWrapper.parentElement).toBe(utilityCluster);
    expect(utilityCluster.lastElementChild).toBe(moreWrapper);
    expect(moreWrapper.className.split(" ")).toContain("hidden");
    expect(moreWrapper.className.split(" ")).toContain("lg:block");
    expect(moreWrapper.className.split(" ")).toContain("shrink-0");
  });

  it("keeps the rail hidden below xl in the regular PlayerBar", () => {
    renderPlayer();
    const rail = screen.getByTestId("volume-bar");

    expect(rail.className).toContain("hidden");
    expect(rail.className).toContain("xl:flex");
  });

  it("renders the MoreMenu as the regular track menu", () => {
    renderPlayer();
    const more = screen.getByTestId("playerbar-more-menu");
    expect(more.getAttribute("data-track-id")).toBe("track-1");
    expect(more.getAttribute("data-player-bar-mode")).toBe("true");
  });

  it("renders neither the MoreMenu nor the Like without a current track (40px slot stays)", () => {
    renderPlayer({ currentTrack: null });
    expect(screen.queryByTestId("playerbar-more-menu")).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.add_favorite }),
    ).toBeNull();

    // The Like wrapper keeps its 40px slot even with no track, so the left
    // cell still mirrors the right one and Play stays centred.
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const likeWrapper = leftCell.children[1] as HTMLElement;
    expect(likeWrapper.className.split(" ")).toContain("w-10");
    expect(likeWrapper.className.split(" ")).toContain("h-10");
    expect(likeWrapper.children).toHaveLength(0);
  });

  it("keeps the play-mode button wired and styled for an active mode", () => {
    const onTogglePlayMode = vi.fn();
    renderPlayer({ playMode: "shuffle", onTogglePlayMode });
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    expect(mode.className).toContain("text-brand-text");
    fireEvent.click(mode);
    expect(onTogglePlayMode).toHaveBeenCalledTimes(1);
  });

  it("moves the Like out of the left column into the transport's leading cell", async () => {
    const { container } = renderPlayer();
    const row = contentRow(container.firstElementChild as HTMLElement);
    const leftColumn = row.children[0] as HTMLElement;
    const middleColumn = row.children[1] as HTMLElement;
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    expect(leftColumn.contains(heart)).toBe(false);
    expect(middleColumn.contains(heart)).toBe(true);
    expect(leftColumn.contains(screen.getByTestId("playerbar-more-menu"))).toBe(
      false,
    );
  });

  it("renders exactly ONE play-mode button", () => {
    renderPlayer();
    expect(
      screen.getAllByRole("button", { name: en.player.play_mode }),
    ).toHaveLength(1);
  });
});

describe("PlayerBar centre transport group (playerbar-transport-group)", () => {
  it("orders the centre group: Like → prev → play → next → play mode", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    const transport = play.parentElement as HTMLElement;
    const labels = Array.from(transport.querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      en.player.add_favorite,
      en.player.prev,
      en.player.play,
      en.player.next,
      en.player.play_mode,
    ]);
    // Like is the FIRST button in the transport (its leading cell).
    expect(transport.querySelector("button")).toBe(heart);
  });

  it("gives Like → Prev → Play → Next → Mode the same gap utilities", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;
    const prev = screen.getByRole("button", { name: en.player.prev });
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    // The grid gap and both in-cell gaps are the same utilities, so every
    // visible gap in the group is identical (0.75rem, sm 1.5rem).
    expect(transport.className).toContain("gap-x-3");
    expect(transport.className).toContain("sm:gap-x-6");
    for (const cell of [leftCell, rightCell]) {
      expect(cell.className.split(" ")).toContain("gap-3");
      expect(cell.className.split(" ")).toContain("sm:gap-6");
    }
    // Left cell: [placeholder][Like wrapper][Prev]. The Like sits in the SAME
    // cell as Prev, so their gap is the cell's gap (no TrackInfo column away).
    expect(leftCell.contains(heart)).toBe(true);
    expect(leftCell.lastElementChild).toBe(prev);
    // Right cell: [Next][Mode][duration] — the duration uses the same gap as
    // the buttons.
    expect(rightCell.children).toHaveLength(3);
    expect(rightCell.children[2]).toBe(
      screen.getByTestId("playerbar-time-display"),
    );
  });

  it("keeps Play the middle cell with symmetric 1fr sides (Like slot mirrors the mode button)", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;

    expect(transport.children[1]).toBe(play);
    // jsdom has no layout: assert the structural symmetry instead. Below lg
    // the heart is hidden and an invisible 40px box fills its slot; from lg
    // the heart's wrapper is that same 40px box. The mode button is p-2 (8px)
    // + w-6 icon (24px) + p-2 = 40px, so the two 1fr cells measure equally.
    const placeholder = leftCell.children[0] as HTMLElement;
    const likeWrapper = leftCell.children[1] as HTMLElement;
    expect(placeholder.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder.className.split(" ")).toContain("lg:hidden");
    expect(placeholder.className.split(" ")).toContain("w-10");
    expect(placeholder.className.split(" ")).toContain("h-10");
    expect(placeholder.querySelector("button")).toBeNull();

    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(likeWrapper.className.split(" ")).toContain("hidden");
    expect(likeWrapper.className.split(" ")).toContain("lg:flex");
    expect(likeWrapper.className.split(" ")).toContain("w-10");
    expect(likeWrapper.className.split(" ")).toContain("h-10");
    expect(likeWrapper.children).toHaveLength(1);

    const mode = screen.getByRole("button", { name: en.player.play_mode });
    expect(mode.className).toContain("p-2");
    expect(rightCell.contains(mode)).toBe(true);
  });
});
