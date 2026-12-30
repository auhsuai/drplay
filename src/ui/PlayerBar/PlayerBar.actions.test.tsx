// @vitest-environment jsdom
import { makeTrack, renderPlayer, __hoisted } from "./playerBarTestUtils";
import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlayerBar } from "./PlayerBar";
import en from "../../locales/en/translation.json";
import { FAVORITES_UPDATED_EVENT } from "../../utils/favorites";
const { isFavorite, addFavorite, removeFavorite, fakeController } = __hoisted();

describe("PlayerBar favorite (heart) button", () => {
  it("checks favorite status for the current track and renders the heart button (not liked)", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    expect(btn).toBeTruthy();
    expect(isFavorite).toHaveBeenCalledWith("track-1");
  });

  it("shows the liked state (remove aria-label + filled class) when isFavorite resolves true", async () => {
    isFavorite.mockResolvedValue(true);
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.remove_favorite,
    });
    expect(btn.className).toContain("text-brand-text");
  });

  it("calls addFavorite and flips to liked on click when not liked", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.remove_favorite });
    expect(addFavorite).toHaveBeenCalledTimes(1);
    expect(addFavorite).toHaveBeenCalledWith(
      expect.objectContaining({ id: "track-1" }),
    );
    expect(removeFavorite).not.toHaveBeenCalled();
  });

  it("calls removeFavorite on click when already liked", async () => {
    isFavorite.mockResolvedValue(true);
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.remove_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(removeFavorite).toHaveBeenCalledTimes(1);
    expect(removeFavorite).toHaveBeenCalledWith("track-1");
    expect(addFavorite).not.toHaveBeenCalled();
  });

  it("re-checks favorite status when the track id changes", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(isFavorite).toHaveBeenCalledWith("track-2");
  });

  it("re-checks the current track when favorites-updated fires elsewhere (no stale heart)", async () => {
    renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();
    isFavorite.mockResolvedValue(true);

    act(() => {
      window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
    });

    expect(isFavorite).toHaveBeenCalledWith("track-1");
    await screen.findByRole("button", { name: en.player.remove_favorite });
  });

  it("drops an in-flight favorites-updated re-check when the track changed (no cross-track heart race)", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    let resolveStale!: (liked: boolean) => void;
    isFavorite.mockImplementation((trackId: string) =>
      trackId === "track-1"
        ? new Promise<boolean>((res) => {
            resolveStale = res;
          })
        : Promise.resolve(false),
    );

    // favorites-updated fires while track-1 is still current → the re-check
    // starts and its response is held in flight.
    act(() => {
      window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
    });
    expect(resolveStale).toBeTypeOf("function");

    // The user moves on to track-2 while the track-1 re-check is pending.
    isFavorite.mockClear();
    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );
    await screen.findByRole("button", { name: en.player.add_favorite });

    // When the LATE track-1 response finally lands, it must NOT flip
    // track-2's heart (track-2 was never favorited — the old fixed
    // `() => false` stale-check let the stale `true` through here).
    await act(async () => {
      resolveStale(true);
      await Promise.resolve();
    });

    expect(
      screen.queryByRole("button", { name: en.player.remove_favorite }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.add_favorite }),
    ).not.toBeNull();
  });

  it("does not crash when favorites-updated fires with no current track", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();

    rerender(
      <PlayerBar
        currentTrack={null}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );

    expect(() => {
      act(() => {
        window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
      });
    }).not.toThrow();
    expect(isFavorite).not.toHaveBeenCalled();
  });

  it("ignores a second click while the first toggle is still in flight (no duplicate add)", async () => {
    let resolveAdd: (() => void) | undefined;
    addFavorite.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveAdd = res;
        }),
    );
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(addFavorite).toHaveBeenCalledTimes(1);
    act(() => {
      resolveAdd?.();
    });
    await screen.findByRole("button", { name: en.player.remove_favorite });
  });

  it("resets the toggle guard after completion so the next click can remove", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.remove_favorite });
    expect(addFavorite).toHaveBeenCalledTimes(1);

    const removeBtn = screen.getByRole("button", {
      name: en.player.remove_favorite,
    });
    fireEvent.click(removeBtn);
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(removeFavorite).toHaveBeenCalledTimes(1);
    expect(removeFavorite).toHaveBeenCalledWith("track-1");
  });
});


describe("PlayerBar queue toggle lives in the MoreMenu", () => {
  it("forwards isQueueOpen + onToggleQueue to the MoreMenu (no standalone queue button)", () => {
    const onToggleQueue = vi.fn();
    const { rerender } = renderPlayer({ isQueueOpen: false, onToggleQueue });

    const more = screen.getByTestId("playerbar-more-menu");
    expect(more.getAttribute("data-queue-open")).toBe("false");
    expect(more.getAttribute("data-queue-toggle")).toBe("true");
    // The "Play Queue" label lives inside the real menu, never as a bar button.
    expect(screen.queryByRole("button", { name: en.queue.open })).toBeNull();

    fireEvent.click(more);
    expect(onToggleQueue).toHaveBeenCalledTimes(1);

    rerender(
      <PlayerBar
        currentTrack={makeTrack()}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={true}
        onToggleQueue={onToggleQueue}
      />,
    );

    expect(more.getAttribute("data-queue-open")).toBe("true");
  });
});


describe("PlayerBar volume drag + mute (P2-01-3, P2-01-4)", () => {
  function volumeBar() {
    const bar = screen.getByTestId("volume-bar");
    const rect = {
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  it("BUG regression: dragging while muted unmutes the engine (toggleMute) and applies the volume", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);
  });

  it("BUG regression: the unmute toggle fires once per drag (idempotent across moves)", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);

    // Engine is now unmuted — later moves in the same drag must not toggle again.
    fakeController.isMuted.mockReturnValue(false);
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.5);
  });

  it("dragging to 0 while muted does NOT unmute", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 0, pointerId: 1 });
    });

    expect(fakeController.toggleMute).not.toHaveBeenCalled();
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0);
  });

  it("a foreign pointer cannot drive the drag (owner pointerId only)", () => {
    renderPlayer();
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);

    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);

    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.5);
  });

  it("BUG regression: pointercancel ends the drag (no stuck active state, no leaked listeners)", () => {
    renderPlayer();
    const bar = volumeBar();
    const fill = bar.firstElementChild as HTMLElement;

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fill.className).toContain("!bg-brand-primary");

    act(() => {
      fireEvent.pointerCancel(window, { clientX: 100, pointerId: 1 });
    });
    expect(fill.className).not.toContain("!bg-brand-primary");

    const calls = fakeController.setVolume.mock.calls.length;
    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.setVolume.mock.calls.length).toBe(calls);
  });

  it("R1.4: remount rehydrates volume/mute from the engine (logout→login)", () => {
    // Engine keeps volume/mute across release(); the slider must read them
    // back at mount instead of resetting to its 1/false defaults.
    fakeController.getVolume.mockReturnValue(0.4);
    fakeController.isMuted.mockReturnValue(true);
    const first = renderPlayer();
    const fill = (): HTMLElement =>
      screen.getByTestId("volume-bar").firstElementChild as HTMLElement;
    expect(fill().style.width).toBe("0%"); // muted engine → empty bar

    first.unmount();
    fakeController.isMuted.mockReturnValue(false); // re-login: engine still at 0.4
    renderPlayer();
    expect(fill().style.width).toBe("40%");
  });

  it("BUG regression: unmounting mid-drag removes the volume drag's window listeners (no leak)", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderPlayer();
    const bar = volumeBar();
    const callsBeforeDrag = addSpy.mock.calls.length;
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    // Identity of the listeners VolumeSlider registered on pointerdown. Scope
    // the lookup to calls made during this pointerdown: SeekRail also
    // registers a window pointerup listener on mount, and matching that one
    // would let its own cleanup mask a missing volume cleanup.
    const dragAddCalls = addSpy.mock.calls.slice(callsBeforeDrag);
    const volumeMoveListener = dragAddCalls.find(
      ([type]) => type === "pointermove",
    )?.[1];
    const volumeFinishListener = dragAddCalls.find(
      ([type]) => type === "pointerup",
    )?.[1];
    expect(volumeMoveListener).toBeTruthy();

    removeSpy.mockClear();
    unmount();

    expect(removeSpy).toHaveBeenCalledWith("pointermove", volumeMoveListener);
    expect(removeSpy).toHaveBeenCalledWith("pointerup", volumeFinishListener);
    expect(removeSpy).toHaveBeenCalledWith(
      "pointercancel",
      volumeFinishListener,
    );
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});
