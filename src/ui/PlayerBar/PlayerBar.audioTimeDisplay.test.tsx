// @vitest-environment jsdom
/**
 * PlayerBar audio layout (Task 3): the seekbar becomes the shared top-edge
 * rail and the `current / total` read-out moves next to the transport group,
 * inside the free space before the volume column.
 */
import type { ReactElement } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";
import {
  contentRow,
  makeTrack,
  renderPlayer,
  __hoisted,
} from "./playerBarTestUtils";
import { PlayerBar } from "./PlayerBar";

const { fakeController } = __hoisted();

function rerenderWithTrack(
  rerender: (ui: ReactElement) => void,
  track: ReturnType<typeof makeTrack>,
) {
  rerender(
    <PlayerBar
      currentTrack={track}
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
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PlayerBar audio time read-out placement", () => {
  it("sits in the transport's right cell right after the queue/play-mode button, sharing its gap rhythm and keeping Play centred", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const centerColumn = transport.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;
    const next = screen.getByRole("button", { name: en.player.next });
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    const wrapper = screen.getByTestId("playerbar-time-display");
    const volumeRail = screen.getByTestId("volume-bar");
    const more = screen.getByTestId("playerbar-more-menu");

    // Right cell order: Next → queue/play-mode button → duration. All three
    // are siblings in the SAME flex row, so the cell's gap (gap-3 = 12px
    // below sm, sm:gap-6 = 24px at sm+) applies identically to Next↔queue
    // and queue↔duration. No absolute positioning / margin overrides.
    expect(rightCell.children[0]).toBe(next);
    expect((rightCell.children[1] as HTMLElement).contains(mode)).toBe(true);
    expect(rightCell.children[2]).toBe(wrapper);
    expect(mode.parentElement?.parentElement).toBe(rightCell);
    expect(wrapper.parentElement).toBe(rightCell);
    const rightCellClasses = rightCell.className.split(" ");
    expect(rightCellClasses).toContain("gap-3");
    expect(rightCellClasses).toContain("sm:gap-6");
    const wrapperClasses = wrapper.className.split(" ");
    expect(wrapperClasses).toContain("items-center");
    expect(wrapperClasses).toContain("shrink-0");
    expect(wrapperClasses).not.toContain("absolute");
    expect(wrapperClasses).not.toContain("left-full");
    expect(wrapperClasses.some((c) => c.startsWith("ml-"))).toBe(false);

    // Balancing geometry: the transport is the outer grid's centred auto
    // column; its own left/right cells are equal 1fr tracks (CSS Grid
    // resolves both to the larger max-content contribution), so Play stays
    // dead centre and the left cell's extra space mirrors the duration width.
    expect(row.className.split(" ")).toContain("grid-cols-[1fr_auto_1fr]");
    expect(row.children[1]).toBe(centerColumn);
    expect(transport.className.split(" ")).toContain(
      "grid-cols-[1fr_auto_1fr]",
    );
    expect(transport.children[1]).toBe(play);
    expect(transport.className.split(" ")).toContain("gap-x-3");
    expect(transport.className.split(" ")).toContain("sm:gap-x-6");
    expect(leftCell.className.split(" ")).toContain("gap-3");
    expect(leftCell.className.split(" ")).toContain("sm:gap-6");
    expect(rightCellClasses).toContain("gap-3");
    expect(rightCellClasses).toContain("sm:gap-6");
    expect(centerColumn.className.split(" ")).not.toContain("absolute");
    expect(centerColumn.className.split(" ")).not.toContain("relative");

    // DOM order: after the play-mode button, before volume/More.
    expect(
      mode.compareDocumentPosition(wrapper) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      wrapper.compareDocumentPosition(volumeRail) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      wrapper.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(row.contains(wrapper)).toBe(true);
  });

  it("uses the primary text colour (white in dark theme), never muted gray", () => {
    renderPlayer();
    const time = screen.getByTestId("video-time-display");
    const timeClasses = time.className.split(" ");

    expect(timeClasses).toContain("text-gray-900");
    expect(timeClasses).toContain("dark:text-white");
    expect(timeClasses).not.toContain("text-gray-500");
    expect(timeClasses).not.toContain("dark:text-gray-400");
    expect(timeClasses).toContain("tabular-nums");
    expect(timeClasses).toContain("whitespace-nowrap");
    expect(timeClasses).toContain("shrink-0");
  });

  it("shows current / total and updates on timeupdate, durationchange and track change", () => {
    const { rerender } = renderPlayer();
    expect(screen.getByTestId("video-time-current").textContent).toBe("0:00");
    expect(screen.getByTestId("video-time-total").textContent).toBe("--:--");
    expect(screen.getByTestId("video-time-display").textContent).toBe(
      "0:00 / --:--",
    );

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 65, duration: 240 });
    });
    expect(screen.getByTestId("video-time-current").textContent).toBe("1:05");
    expect(screen.getByTestId("video-time-total").textContent).toBe("4:00");
    expect(screen.getByTestId("video-time-display").textContent).toBe(
      "1:05 / 4:00",
    );

    act(() => {
      fakeController._emit("durationchange", { duration: 300 });
    });
    expect(screen.getByTestId("video-time-total").textContent).toBe("5:00");

    rerenderWithTrack(
      rerender,
      makeTrack({ id: "track-2", restoreTime: 3, restoreDuration: 200 }),
    );
    expect(screen.getByTestId("video-time-current").textContent).toBe("0:03");
    expect(screen.getByTestId("video-time-total").textContent).toBe("3:20");

    act(() => {
      fakeController._emit("timeupdate", {
        trackId: "track-1",
        currentTime: 999,
        duration: 1000,
      });
    });
    expect(screen.getByTestId("video-time-display").textContent).toBe(
      "0:03 / 3:20",
    );
  });

  it("keeps drag-seeking working and refreshes the clock on the engine's follow-up timeupdate", () => {
    fakeController.seek.mockClear();
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledWith(120);

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 120, duration: 240 });
    });
    expect(screen.getByTestId("video-time-display").textContent).toBe(
      "2:00 / 4:00",
    );
  });
});

describe("PlayerBar audio time read-out responsive rules", () => {
  it("hides the clock via the shared hidden/breakpoint pattern while controls stay interactive", () => {
    const onTogglePlay = vi.fn();
    const onTogglePlayMode = vi.fn();
    const onToggleQueue = vi.fn();
    renderPlayer({ onTogglePlay, onTogglePlayMode, onToggleQueue });

    const wrapperClasses = screen
      .getByTestId("playerbar-time-display")
      .className.split(" ");
    expect(wrapperClasses).toContain("hidden");
    expect(wrapperClasses).toContain("md:flex");

    const display = screen.getByTestId("video-time-display");
    expect(display.className.split(" ")).toContain("whitespace-nowrap");
    expect(display.className.split(" ")).toContain("shrink-0");
    expect(display.className).not.toContain("truncate");
    expect(display.className).not.toContain("overflow-hidden");

    // Volume rail / More keep their pre-existing responsive rules.
    expect(screen.getByTestId("volume-bar").className).toContain("hidden");
    expect(screen.getByTestId("volume-bar").className).toContain("xl:flex");
    const moreWrapper = screen.getByTestId("playerbar-more-menu")
      .parentElement as HTMLElement;
    expect(moreWrapper.className.split(" ")).toContain("hidden");
    expect(moreWrapper.className.split(" ")).toContain("lg:block");

    fireEvent.click(screen.getByRole("button", { name: en.player.play }));
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: en.player.play_mode }));
    expect(onTogglePlayMode).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("playerbar-more-menu"));
    expect(onToggleQueue).toHaveBeenCalledTimes(1);
    expect(() => {
      fireEvent.click(screen.getByRole("button", { name: en.player.mute }));
    }).not.toThrow();
  });
});

describe("PlayerBar audio time read-out width reservation", () => {
  beforeEach(() => {
    fakeController.seek.mockClear();
  });

  it.each([
    ["under 10 minutes", 240, "4:00", "max(52px, 5ch)"],
    ["just under 10 minutes", 599, "9:59", "max(52px, 5ch)"],
    ["at 10 minutes", 600, "10:00", "max(52px, 5ch)"],
    ["over 10 minutes", 754, "12:34", "max(52px, 5ch)"],
    ["over 1 hour", 3723, "1:02:03", "max(52px, 7ch)"],
    ["9:59:59", 35999, "9:59:59", "max(52px, 7ch)"],
    ["over 10 hours", 36000, "10:00:00", "max(52px, 8ch)"],
  ])(
    "reserves the widest slot for a %s track (%s)",
    (_label, duration, totalText, expectedWidth) => {
      renderPlayer({ currentTrack: makeTrack({ restoreDuration: duration }) });
      const current = screen.getByTestId("video-time-current");
      const total = screen.getByTestId("video-time-total");

      expect(total.textContent).toBe(totalText);
      expect(current.style.minWidth).toBe(expectedWidth);
      expect(total.style.minWidth).toBe(expectedWidth);
      expect(current.className.split(" ")).toContain("text-right");
      expect(total.className.split(" ")).toContain("text-left");
    },
  );

  it("keeps slot widths and the slash fixed when ticking across 9:59→10:00, 59:59→1:00:00 and 9:59:59→10:00:00", () => {
    const cases = [
      {
        id: "a",
        duration: 600,
        from: 599,
        to: 600,
        before: "9:59",
        after: "10:00",
        total: "10:00",
        width: "max(52px, 5ch)",
      },
      {
        id: "b",
        duration: 3600,
        from: 3599,
        to: 3600,
        before: "59:59",
        after: "1:00:00",
        total: "1:00:00",
        width: "max(52px, 7ch)",
      },
      {
        id: "c",
        duration: 36000,
        from: 35999,
        to: 36000,
        before: "9:59:59",
        after: "10:00:00",
        total: "10:00:00",
        width: "max(52px, 8ch)",
      },
    ];

    for (const c of cases) {
      const { unmount } = renderPlayer({
        currentTrack: makeTrack({
          id: c.id,
          restoreTime: c.from,
          restoreDuration: c.duration,
        }),
      });

      const currentBefore = screen.getByTestId("video-time-current");
      const totalBefore = screen.getByTestId("video-time-total");
      const separatorBefore = screen.getByTestId("video-time-separator");
      expect(currentBefore.textContent).toBe(c.before);
      expect(totalBefore.textContent).toBe(c.total);
      expect(currentBefore.style.minWidth).toBe(c.width);
      expect(totalBefore.style.minWidth).toBe(c.width);
      expect(separatorBefore.textContent).toBe(" / ");
      expect(separatorBefore.previousElementSibling).toBe(currentBefore);
      expect(separatorBefore.nextElementSibling).toBe(totalBefore);

      act(() => {
        fakeController._emit("timeupdate", {
          currentTime: c.to,
          duration: c.duration,
        });
      });

      const currentAfter = screen.getByTestId("video-time-current");
      const totalAfter = screen.getByTestId("video-time-total");
      const separatorAfter = screen.getByTestId("video-time-separator");
      expect(currentAfter.textContent).toBe(c.after);
      expect(totalAfter.textContent).toBe(c.total);
      expect(currentAfter.style.minWidth).toBe(c.width);
      expect(totalAfter.style.minWidth).toBe(c.width);
      expect(separatorAfter).toBe(separatorBefore);
      expect(separatorAfter.textContent).toBe(" / ");
      expect(separatorAfter.previousElementSibling).toBe(currentBefore);
      expect(separatorAfter.nextElementSibling).toBe(totalBefore);

      unmount();
    }
  });
});
