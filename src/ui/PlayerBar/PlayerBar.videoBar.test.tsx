// @vitest-environment jsdom
/**
 * Unified PlayerBar UI for video files while the video is hidden (Now Playing
 * closed): video-style bar (transport left, title centered, volume + Show
 * video + More right) instead of the audio-style bar, with the slot next to
 * More repurposed from fullscreen to "Show video" (ChevronUp).
 */
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
import { makeTrack, renderPlayer } from "./playerBarTestUtils";

function videoTrack(overrides: Partial<ReturnType<typeof makeTrack>> = {}) {
  return makeTrack({
    title: "Movie",
    originalName: "Movie.mkv",
    ...overrides,
  });
}

describe("PlayerBar with a hidden video track", () => {
  it("renders the video-style bar: title centered, transport on the left, no audio TrackInfo", () => {
    renderPlayer({ currentTrack: videoTrack() });

    const title = screen.getByTestId("playerbar-video-title");
    expect(title.textContent).toBe("Movie");
    expect(title.className).toContain("text-center");
    expect(title.className).toContain("truncate");

    expect(screen.getByRole("button", { name: en.player.prev })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.play })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.next })).toBeTruthy();

    // Audio-style affordances are gone for video files.
    expect(
      screen.queryByRole("button", { name: en.player.view_now_playing }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.play_mode }),
    ).toBeNull();
  });

  it("puts the Show video button in the slot next to More: ChevronUp icon, tooltip + aria-label, click opens Now Playing", () => {
    const onExpandNowPlaying = vi.fn();
    renderPlayer({ currentTrack: videoTrack(), onExpandNowPlaying });

    const showVideo = screen.getByRole("button", {
      name: en.player.show_video,
    });
    expect(showVideo.getAttribute("title")).toBe(en.player.show_video);
    expect(
      showVideo.querySelector("[data-testid='chevron-up-icon']"),
    ).not.toBeNull();

    const rail = screen.getByTestId("volume-bar");
    const volumeRoot = rail.parentElement?.parentElement as HTMLElement;
    const more = screen.getByTestId("playerbar-more-menu");
    const moreWrapper = more.parentElement as HTMLElement;
    const rightCluster = moreWrapper.parentElement as HTMLElement;

    // Same right-cluster order as the visible video bar: volume -> slot -> More.
    expect(rightCluster.contains(showVideo)).toBe(true);
    expect(volumeRoot.nextElementSibling).toBe(showVideo);
    expect(showVideo.nextElementSibling).toBe(moreWrapper);

    fireEvent.click(showVideo);
    expect(onExpandNowPlaying).toHaveBeenCalledTimes(1);
  });

  it("has no fullscreen toggle in the hidden bar (the slot is Show video)", () => {
    renderPlayer({ currentTrack: videoTrack() });

    expect(
      screen.queryByRole("button", { name: en.player.fullscreen }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.exit_fullscreen }),
    ).toBeNull();
  });

  it("keeps the regular More menu behavior (player-bar mode, queue wiring)", () => {
    renderPlayer({ currentTrack: videoTrack() });

    const more = screen.getByTestId("playerbar-more-menu");
    expect(more.getAttribute("data-player-bar-mode")).toBe("true");
  });

  it("classifies video from the track name when originalName is absent", () => {
    renderPlayer({ currentTrack: makeTrack({ title: "clip.mp4" }) });

    expect(screen.getByTestId("playerbar-video-title").textContent).toBe(
      "clip.mp4",
    );
    expect(
      screen.getByRole("button", { name: en.player.show_video }),
    ).toBeTruthy();
  });
});

describe("PlayerBar with a hidden video track — audio time cluster stays out", () => {
  it("renders only the video bar's leading clock (no audio time cluster) and keeps the top rail", () => {
    renderPlayer({ currentTrack: videoTrack() });

    expect(screen.queryByTestId("playerbar-time-display")).toBeNull();
    expect(screen.getAllByTestId("video-time-display")).toHaveLength(1);

    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const clock = screen.getByTestId("video-time-display");
    expect(transport.contains(clock)).toBe(true);

    const elapsed = screen.getByTestId("seek-elapsed");
    expect(elapsed.className.split(" ")).toContain("hidden");
    expect(screen.getByTestId("seek-total").className.split(" ")).toContain(
      "hidden",
    );
    const wrapper = elapsed.parentElement as HTMLElement;
    expect(wrapper.className.split(" ")).toContain("absolute");
    expect(wrapper.className.split(" ")).toContain("top-0");
  });
});

describe("PlayerBar with an audio track", () => {
  it("keeps the audio UI and never renders the Show video button", () => {
    renderPlayer();

    expect(
      screen.queryByRole("button", { name: en.player.show_video }),
    ).toBeNull();
    expect(screen.queryByTestId("playerbar-video-title")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.player.view_now_playing }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.player.play_mode }),
    ).toBeTruthy();
  });
});
