// @vitest-environment jsdom
/**
 * The ONE owner of the fullscreen player-bar visibility policy: a single
 * 1000ms auto-hide timer that only runs in fullscreen, is suspended while a
 * menu is open, coalesces mousemove through one rAF and leaves no timer or
 * listener behind on exit / unmount.
 */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeHoverHandlers } from "./useFullscreenChrome";
import {
  FULLSCREEN_CHROME_HIDE_MS,
  useFullscreenChrome,
} from "./useFullscreenChrome";

/** rAF is faked explicitly: the hook coalesces pointer activity through it, and
 *  vitest's default fake-timer list does not include it. */
type FakeMethod =
  | "setTimeout"
  | "clearTimeout"
  | "requestAnimationFrame"
  | "cancelAnimationFrame"
  | "Date";

const FAKE_TIMERS: { toFake: FakeMethod[] } = {
  toFake: [
    "setTimeout",
    "clearTimeout",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "Date",
  ],
};

/**
 * The harness exposes the hook through the DOM instead of a module-level
 * variable: `data-visible` is the observable contract, and the two buttons are
 * how a test drives `revealChrome` / `setMenuOpen` exactly as the real callers
 * do (an event prop and the command context).
 *
 * `hover` stands in for ONE interactive chrome control (the real ones are the
 * floating bar root and the collapse chevron): it spreads the hook's
 * `chromeHoverHandlers`, so enter/leave exercise the exact handlers React will
 * install on those elements, and it carries the `data-chrome-surface` marker the
 * hide-time hit test resolves against.
 */
const hoverHandlerIdentities: ChromeHoverHandlers[] = [];

function Harness({
  isFullscreen,
  paused = false,
}: {
  isFullscreen: boolean;
  paused?: boolean;
}) {
  const { chromeVisible, revealChrome, setMenuOpen, chromeHoverHandlers } =
    useFullscreenChrome({ isFullscreen, paused });
  hoverHandlerIdentities.push(chromeHoverHandlers);
  return (
    <div data-testid="chrome" data-visible={String(chromeVisible)}>
      <button
        type="button"
        data-testid="reveal"
        onClick={revealChrome}
        onPointerMove={revealChrome}
      />
      <button
        type="button"
        data-testid="menu"
        onClick={() => {
          setMenuOpen(true);
        }}
      />
      <button
        type="button"
        data-testid="menu-close"
        onClick={() => {
          setMenuOpen(false);
        }}
      />
      <button
        type="button"
        data-testid="hover"
        data-chrome-surface=""
        {...chromeHoverHandlers}
      />
    </div>
  );
}

function click(id: string): void {
  const el = document.querySelector<HTMLButtonElement>(`[data-testid='${id}']`);
  if (!el) throw new Error(`${id} button not rendered`);
  fireEvent.click(el);
}

function visible(): boolean {
  return (
    document
      .querySelector("[data-testid='chrome']")
      ?.getAttribute("data-visible") === "true"
  );
}

function renderHarness(isFullscreen: boolean) {
  const view = render(<Harness isFullscreen={isFullscreen} />);
  if (!isFullscreen) return view;
  act(() => {
    view.rerender(<Harness isFullscreen />);
  });
  return view;
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function frame(): void {
  advance(16);
}

function pointerMove(): void {
  act(() => {
    window.dispatchEvent(new Event("pointermove"));
  });
}

/** The pointer rests on a chrome control (bar root / collapse chevron). */
function hoverEnter(): void {
  const el = document.querySelector<HTMLButtonElement>("[data-testid='hover']");
  if (!el) throw new Error("hover control not rendered");
  fireEvent.pointerEnter(el);
}

/** The pointer leaves every chrome control (e.g. back onto the picture). */
function hoverLeave(): void {
  const el = document.querySelector<HTMLButtonElement>("[data-testid='hover']");
  if (!el) throw new Error("hover control not rendered");
  fireEvent.pointerLeave(el);
}

/** A REAL pointer move to a coordinate: the position the hide-time hit test
 *  resolves. No enter/leave is implied — that is the whole point. */
function pointerMoveTo(x: number, y: number): void {
  act(() => {
    window.dispatchEvent(
      new MouseEvent("pointermove", { clientX: x, clientY: y }),
    );
  });
}

/** The control that carries `data-chrome-surface` (the bar / chevron stand-in). */
function chromeSurface(): HTMLElement {
  const el = document.querySelector<HTMLElement>("[data-chrome-surface]");
  if (!el) throw new Error("chrome surface not rendered");
  return el;
}

/** The picture: inside the player, not a control. */
function picture(): HTMLElement {
  const el = document.querySelector<HTMLElement>("[data-testid='chrome']");
  if (!el) throw new Error("chrome container not rendered");
  return el;
}

/** jsdom has no hit test; aim the hook's `elementFromPoint` at `element`. */
function hitTestReturns(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
    writable: true,
  });
}

beforeEach(() => {
  vi.useFakeTimers(FAKE_TIMERS);
  document.body.innerHTML = "";
  hoverHandlerIdentities.length = 0;
});

afterEach(() => {
  cleanup();
  // Spies on window APIs MUST be restored: a spy captures the rAF of the fake
  // timer instance that existed when it was created, so a leaked one silently
  // swallows the next test's frames.
  vi.restoreAllMocks();
  // `hitTestReturns` installs an own property; jsdom has no native one to fall
  // back to, so deleting it restores the "no hit test available" state.
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.useRealTimers();
});

describe("useFullscreenChrome: enter / auto-hide", () => {
  it("entering fullscreen shows the chrome, and 1000ms of no activity hides it", () => {
    const { rerender } = renderHarness(false);
    expect(visible()).toBe(true);

    rerender(<Harness isFullscreen />);
    expect(visible()).toBe(true);

    advance(FULLSCREEN_CHROME_HIDE_MS - 1);
    expect(visible()).toBe(true);

    advance(1);
    expect(visible()).toBe(false);
  });

  it("uses a 1000ms constant", () => {
    expect(FULLSCREEN_CHROME_HIDE_MS).toBe(1000);
  });

  it("never auto-hides outside fullscreen (windowed layout is unchanged)", () => {
    renderHarness(false);

    advance(FULLSCREEN_CHROME_HIDE_MS * 10);

    expect(visible()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useFullscreenChrome: activity reveal", () => {
  it("pointer movement while hidden reveals it immediately and restarts the countdown", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS);
    expect(visible()).toBe(false);

    pointerMove();
    frame();
    expect(visible()).toBe(true);

    // The countdown restarted from the reveal, not from the original entry:
    // a full window past the original deadline it is still painted. (Slack on
    // both sides absorbs the rAF frame the reveal is coalesced through.)
    advance(FULLSCREEN_CHROME_HIDE_MS - 500);
    expect(visible()).toBe(true);
    advance(1000);
    expect(visible()).toBe(false);
  });

  it("coalesces a mouse sweep into at most one state update per frame", () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    for (let i = 0; i < 50; i++) pointerMove();
    frame();

    // 50 pointermove events -> ONE queued animation frame.
    expect(rafSpy).toHaveBeenCalledTimes(1);
  });

  it("a click on the surface reveals the chrome", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS);
    expect(visible()).toBe(false);

    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    frame();

    expect(visible()).toBe(true);
  });

  it("does not attach a pointer listener at all outside fullscreen", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const { rerender } = renderHarness(false);

    const pointerListeners = () =>
      addSpy.mock.calls.filter(
        ([type]) => type === "pointermove" || type === "pointerdown",
      ).length;

    expect(pointerListeners()).toBe(0);

    rerender(<Harness isFullscreen />);
    expect(pointerListeners()).toBe(2);
  });
});

describe("useFullscreenChrome: menus suspend the hide", () => {
  it("an open menu suspends the countdown; closing it resumes with a fresh 1000ms", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    click("menu");
    advance(FULLSCREEN_CHROME_HIDE_MS * 5);
    expect(visible()).toBe(true);

    click("menu-close");
    advance(FULLSCREEN_CHROME_HIDE_MS - 500);
    expect(visible()).toBe(true);
    advance(1000);
    expect(visible()).toBe(false);
  });
});

describe("useFullscreenChrome: hovering a control suspends the hide", () => {
  it("a pointer RESTING on a control keeps the chrome up indefinitely (10x the window)", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    hoverEnter();
    advance(FULLSCREEN_CHROME_HIDE_MS * 10);

    expect(visible()).toBe(true);
    // Suspended means suspended: no countdown is armed at all.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaving the control arms a FRESH full window, never the remainder", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    hoverEnter();
    advance(900); // enter at t=0, leave at t=900
    hoverLeave();

    // The dead bug's deadline (t=1000) is long past here: only a fresh window
    // measured from the LEAVE keeps the chrome up until t=1900.
    advance(FULLSCREEN_CHROME_HIDE_MS - 1); // t=1899
    expect(visible()).toBe(true);

    advance(2); // t=1901
    expect(visible()).toBe(false);
  });

  it("leaving and re-entering before the deadline restarts the countdown", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    hoverEnter();
    advance(900);
    hoverLeave(); // deadline would be t=1900
    advance(500); // t=1400
    expect(visible()).toBe(true);

    hoverEnter(); // the pending deadline must NOT be left running
    advance(FULLSCREEN_CHROME_HIDE_MS * 2); // t=3400, far past t=1900
    expect(visible()).toBe(true);

    hoverLeave(); // fresh full window measured from here
    advance(FULLSCREEN_CHROME_HIDE_MS - 1);
    expect(visible()).toBe(true);

    advance(2);
    expect(visible()).toBe(false);
  });

  it("hover and menu suspension are independent, and leaving hover still runs ONE fresh window", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    hoverEnter();
    click("menu"); // suspends too
    advance(FULLSCREEN_CHROME_HIDE_MS * 3);
    expect(visible()).toBe(true);

    click("menu-close"); // still hovering: no countdown may start
    advance(FULLSCREEN_CHROME_HIDE_MS * 3);
    expect(visible()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    hoverLeave();
    advance(FULLSCREEN_CHROME_HIDE_MS - 1);
    expect(visible()).toBe(true);

    advance(2);
    expect(visible()).toBe(false);
  });

  it("outside fullscreen the handlers are inert (no timer, chromeVisible stays true)", () => {
    renderHarness(false);

    hoverEnter();
    hoverLeave();
    hoverEnter();
    advance(FULLSCREEN_CHROME_HIDE_MS * 10);

    expect(visible()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a hover survives a fullscreen exit/enter cycle (still a true hover)", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    hoverEnter();
    rerender(<Harness isFullscreen={false} />);
    advance(FULLSCREEN_CHROME_HIDE_MS * 3);
    expect(visible()).toBe(true);

    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS * 5);

    // Leaving fullscreen must NOT clear the hover: the pointer never moved.
    expect(visible()).toBe(true);
  });

  it("keeps ONE handler object identity across renders (spread onto elements every render)", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    hoverEnter();
    rerender(<Harness isFullscreen={false} />);
    rerender(<Harness isFullscreen />);

    expect(hoverHandlerIdentities.length).toBeGreaterThan(3);
    expect(new Set(hoverHandlerIdentities).size).toBe(1);
  });
});

describe("useFullscreenChrome: the hide is decided at FIRE time", () => {
  it("a flick that makes the bar hittable under a STATIONARY pointer never hides it", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS);
    expect(visible()).toBe(false);

    hitTestReturns(chromeSurface());

    // ONE flick. While hidden the bar is `pointer-events-none`, so this move
    // landed on the PICTURE: it revealed the chrome and fired no pointerenter
    // on the bar. The pointer never moves again, so enter/leave can never learn
    // the truth — only the hit test at fire time can.
    pointerMoveTo(120, 40);
    frame();
    expect(visible()).toBe(true);

    advance(FULLSCREEN_CHROME_HIDE_MS * 10);

    expect(visible()).toBe(true);
  });

  it("still hides after one window when the pointer is over the picture", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS);
    expect(visible()).toBe(false);

    hitTestReturns(picture());
    pointerMoveTo(600, 300);
    frame();
    expect(visible()).toBe(true);

    // The reveal is coalesced through a rAF, so the countdown is measured from
    // that frame — the point of this test is only that nothing re-arms forever:
    // two windows are enough to be hidden again.
    advance(FULLSCREEN_CHROME_HIDE_MS * 2);

    expect(visible()).toBe(false);
  });

  it("clears the recorded point when the pointer leaves the document (no stale pin)", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    advance(FULLSCREEN_CHROME_HIDE_MS);
    expect(visible()).toBe(false);

    hitTestReturns(chromeSurface());
    pointerMoveTo(120, 40);
    frame();
    expect(visible()).toBe(true);

    // The hit test mock STILL returns the bar (it never moves): only the
    // document-leave clear can explain the hide asserted below.
    act(() => {
      fireEvent.pointerLeave(document.documentElement);
    });

    advance(FULLSCREEN_CHROME_HIDE_MS * 2);

    expect(visible()).toBe(false);
  });
});

describe("useFullscreenChrome: leaving fullscreen", () => {
  it("clears visibility state and cancels the timer (no timer fires afterwards)", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    rerender(<Harness isFullscreen={false} />);
    expect(visible()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    advance(FULLSCREEN_CHROME_HIDE_MS * 10);
    expect(visible()).toBe(true);
  });

  it("repeated enter/exit accumulates neither listeners nor timers", () => {
    const isPointer = (call: unknown[]) =>
      call[0] === "pointermove" || call[0] === "pointerdown";
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { rerender } = renderHarness(false);
    // Baseline: the windowed mode attaches none of our own, so anything counted
    // from here on belongs to the fullscreen cycles (React itself may register
    // its own delegated listeners, hence the relative count).
    const baselineAdds = addSpy.mock.calls.filter(isPointer).length;

    for (let i = 0; i < 5; i++) {
      rerender(<Harness isFullscreen />);
      advance(500);
      rerender(<Harness isFullscreen={false} />);
    }

    const pointerAdds =
      addSpy.mock.calls.filter(isPointer).length - baselineAdds;
    const pointerRemoves = removeSpy.mock.calls.filter(isPointer).length;

    // 5 cycles x 2 listeners, and every one of them released again.
    expect(pointerAdds).toBe(10);
    expect(pointerRemoves).toBeGreaterThanOrEqual(pointerAdds);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unmount leaves no pending timer", () => {
    const { unmount } = renderHarness(false);
    act(() => {
      void 0;
    });
    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useFullscreenChrome: paused playback and held pointer", () => {
  it("a paused video keeps the chrome up indefinitely; resuming starts a fresh window", () => {
    const { rerender } = render(<Harness isFullscreen paused />);
    advance(FULLSCREEN_CHROME_HIDE_MS * 10);
    expect(visible()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    rerender(<Harness isFullscreen paused={false} />);
    advance(FULLSCREEN_CHROME_HIDE_MS - 1);
    expect(visible()).toBe(true);
    advance(1);
    expect(visible()).toBe(false);
  });

  it("holding pointer down (seek/volume drag) suspends hiding; release starts a fresh window", () => {
    const { rerender } = renderHarness(false);
    rerender(<Harness isFullscreen />);

    act(() => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    advance(FULLSCREEN_CHROME_HIDE_MS * 10);
    expect(visible()).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    advance(FULLSCREEN_CHROME_HIDE_MS - 1);
    expect(visible()).toBe(true);
    advance(1);
    expect(visible()).toBe(false);
  });
});
