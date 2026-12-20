// @vitest-environment jsdom
import { mountView, publish, transportButton, pipRoot, hitTestReturns, __hoisted } from "./pipWindowViewTestUtils";
//
// PiP chrome parity (Slice 3/3): the transport row and the top-bar icons are
// the last two places where the PiP window still shipped its own look. These
// tests pin the behaviours the full-screen surfaces already guarantee — the
// spinner/retry ladder, the download gate, ONE merged time read-out, and the
// 1s auto-hide — because "parity" that is not asserted drifts back at the next
// edit.
import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PIP_EVENTS } from "../lib/pipWindow";
import en from "../locales/en/translation.json";
const { mocks } = __hoisted();

describe("PipWindowView chrome auto-hide", () => {
  it("hides the controls after 1s of inactivity", async () => {
    // Installed BEFORE mount: the countdown is armed by a mount effect, so a
    // real timer armed first would never be reachable by advanceTimersByTime.
    vi.useFakeTimers();
    await mountView();

    const controls = screen.getByTestId("pip-controls");
    expect(controls.className).not.toContain("opacity-0");

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(controls.className).not.toContain("opacity-0");

    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(controls.className).toContain("opacity-0");
  });

  it("keeps the chrome up while the pointer rests on the centred transport trio", async () => {
    // Same ordering rule as above: the countdown is armed by a mount effect, so
    // the fake timers must be installed BEFORE the mount.
    vi.useFakeTimers();
    await mountView();

    const controls = screen.getByTestId("pip-controls");
    const button = transportButton();

    fireEvent.pointerEnter(button);
    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    // Resting on play/pause must not hide (nor inert) the button under the
    // cursor: the trio is part of the chrome the pointer is on.
    expect(controls.className).not.toContain("opacity-0");
    expect(controls.hasAttribute("inert")).toBe(false);

    fireEvent.pointerLeave(button);
    act(() => {
      vi.advanceTimersByTime(1_100);
    });
    expect(controls.className).toContain("opacity-0");
    expect(controls.hasAttribute("inert")).toBe(true);
  });

  it("keeps the chrome up when a flick makes the trio hittable under a stationary pointer", async () => {
    vi.useFakeTimers();
    await mountView();

    const controls = screen.getByTestId("pip-controls");
    act(() => {
      vi.advanceTimersByTime(1_100);
    });
    expect(controls.className).toContain("opacity-0");

    // While hidden the chrome is `pointer-events-none` + `inert`, so this ONE
    // flick landed on the VIDEO: it revealed the chrome and fired no
    // pointerenter on the trio. The pointer then stops for good — enter/leave
    // can never learn the truth, only the hit test at fire time can.
    hitTestReturns(transportButton());
    fireEvent.pointerMove(pipRoot());

    act(() => {
      vi.advanceTimersByTime(1_100 * 10);
    });

    expect(controls.className).not.toContain("opacity-0");
    expect(controls.hasAttribute("inert")).toBe(false);
  });

  it("still hides after one window when the flick landed on the video", async () => {
    vi.useFakeTimers();
    await mountView();

    const controls = screen.getByTestId("pip-controls");
    act(() => {
      vi.advanceTimersByTime(1_100);
    });
    expect(controls.className).toContain("opacity-0");

    hitTestReturns(pipRoot());
    fireEvent.pointerMove(pipRoot());
    expect(controls.className).not.toContain("opacity-0");

    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    expect(controls.className).toContain("opacity-0");
  });
});


describe("PipWindowView volume control", () => {
  it("replaces the native range input with the shared rail look", async () => {
    await mountView();

    expect(document.querySelector("input[type='range']")).toBeNull();
    expect(screen.getByTestId("pip-volume-bar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mute" })).toBeTruthy();
  });
});


describe("PipWindowView seek bar gating", () => {
  it("keeps the rail non-seekable once the video ended", async () => {
    await mountView();
    await publish({ hasEnded: true });

    const classes = screen.getByRole("slider").className.split(" ");
    expect(classes).toContain("cursor-default");
    expect(classes).not.toContain("cursor-pointer");
  });

  it("keeps the rail non-seekable while the track errored", async () => {
    await mountView();
    await publish({ hasError: true });

    const classes = screen.getByRole("slider").className.split(" ");
    expect(classes).toContain("cursor-default");
    expect(classes).not.toContain("cursor-pointer");
  });
});


describe("PipWindowView top-bar actions: Return vs Close", () => {
  function topBarButton(name: string): HTMLButtonElement {
    return screen.getByRole("button", { name });
  }

  it("Return hands the video back AND brings the app forward", async () => {
    await mountView();

    fireEvent.click(topBarButton(en.player.pip.return_to_player));

    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "return",
      payload: undefined,
    });
  });

  it("Close dismisses the floating window instead of returning", async () => {
    await mountView();

    fireEvent.click(topBarButton(en.player.pip.close));

    // "closePip" is the background-close action: main must NOT show/focus
    // itself nor reopen Now Playing. Sending "return" here would do all three.
    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "closePip",
      payload: undefined,
    });
    expect(mocks.emitTo).not.toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "return",
      payload: undefined,
    });
  });
});


/**
 * Ctrl+P inside the PiP window. Two layers make this work and both must stay:
 * the native WebView2 accelerator policy (layer one, Rust) stops the browser's
 * print dialog, and this listener (layer two) turns the chord into RETURN.
 *
 * Return, not Close: Ctrl+P is the toggle whose other half opens PiP from the
 * main window (`PLAYER_PIP_TOGGLE` -> `togglePip` -> `returnFromPip`), so the
 * reverse press must bring the app forward symmetrically. The X stays the
 * separate "background close" affordance.
 */
describe("PipWindowView Ctrl+P returns to the app", () => {
  function pressCtrlP(init: KeyboardEventInit = {}): KeyboardEvent {
    return pressKey({ key: "p", ctrlKey: true, ...init });
  }

  function pressKey(init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    window.dispatchEvent(event);
    return event;
  }

  /** Every action name the view sent to main, in order. */
  function actionCalls(): string[] {
    return mocks.emitTo.mock.calls
      .filter(([, event]) => event === PIP_EVENTS.action)
      .map(([, , payload]) => (payload as { action?: string }).action ?? "");
  }

  it("installs the native accelerator policy on mount", async () => {
    await mountView();

    expect(mocks.invoke).toHaveBeenCalledWith("pip_install_keys_cmd");
  });

  it("sends return and consumes the chord", async () => {
    await mountView();

    const event = pressCtrlP();

    expect(event.defaultPrevented).toBe(true);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "return",
      payload: undefined,
    });
    // Toggle symmetry: Ctrl+P is NOT the X, so it must never take the
    // background-close path.
    expect(mocks.emitTo).not.toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "closePip",
      payload: undefined,
    });
  });

  it("ignores the same key without Ctrl", async () => {
    await mountView();

    const event = pressKey({ key: "p" });

    // Superseded contract: a bare `p` used to be "no listener claimed it".
    // Inside PiP NOTHING may reach the app, so the chord is now swallowed —
    // still without emitting anything.
    expect(event.defaultPrevented).toBe(true);
    expect(mocks.emitTo).not.toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "return",
      payload: undefined,
    });
    expect(actionCalls()).toEqual([]);
  });

  it("ignores Ctrl+Shift+P and every other modifier variant", async () => {
    await mountView();

    for (const init of [
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
    ] as KeyboardEventInit[]) {
      const event = pressCtrlP(init);
      // Superseded contract: these variants are not Ctrl+P, so they must not
      // send anything — but they are still blocked like every other key.
      expect(event.defaultPrevented).toBe(true);
    }

    expect(mocks.emitTo).not.toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "return",
      payload: undefined,
    });
    expect(actionCalls()).toEqual([]);
  });
});


/**
 * The PiP window is a bare video surface: it must not forward ANY shortcut to
 * the app. The app's transport keys (Space, arrows, M, P, N, F, ...) are bound
 * on `window` in the MAIN document; if they ever also fired here the floating
 * window would drive playback twice. This block is the blanket half of the
 * policy — Ctrl+P above is the single exception.
 */
describe("PipWindowView blocks every other shortcut", () => {
  interface KeyCase {
    label: string;
    init: KeyboardEventInit;
  }

  const BLOCKED_KEYS: KeyCase[] = [
    { label: "Space", init: { key: " " } },
    { label: "ArrowRight", init: { key: "ArrowRight" } },
    { label: "Shift+ArrowRight", init: { key: "ArrowRight", shiftKey: true } },
    { label: "m", init: { key: "m" } },
    { label: "f", init: { key: "f" } },
    { label: "n", init: { key: "n" } },
    { label: "bare p", init: { key: "p" } },
    { label: "F12", init: { key: "F12" } },
  ];

  for (const { label, init } of BLOCKED_KEYS) {
    it(`swallows ${label} without emitting an action`, async () => {
      await mountView();

      const event = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
      // The PiP view only ever SENDS actions; a blocked key must send none.
      const actions = mocks.emitTo.mock.calls
        .filter(([, name]) => name === PIP_EVENTS.action)
        .map(([, , payload]) => (payload as { action?: string }).action);
      expect(actions).toEqual([]);
    });
  }

  it("blocks the key before a bubble-phase listener can act on it", async () => {
    await mountView();

    const sawBubble = vi.fn();
    // Bubble phase on `window` is the LAST stop of the propagation path, so it
    // stands in for any app shortcut handler that might be mounted later.
    window.addEventListener("keydown", sawBubble);
    try {
      const event = new KeyboardEvent("keydown", {
        key: " ",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(event);

      expect(sawBubble).toHaveBeenCalledTimes(1);
      expect(
        (sawBubble.mock.calls[0]?.[0] as KeyboardEvent).defaultPrevented,
      ).toBe(true);
    } finally {
      window.removeEventListener("keydown", sawBubble);
    }
  });

  it("keeps the chrome revealed by a blocked key", async () => {
    vi.useFakeTimers();
    await mountView();

    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    const controls = screen.getByTestId("pip-controls");
    expect(controls.className).toContain("opacity-0");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: " ",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(controls.className).not.toContain("opacity-0");
  });
});


/**
 * The PiP document renders this view instead of `App`, so `useAppGlobalEvents`
 * (the main window's blanket block) never mounts there and WebView2 would show
 * its own menu — reload / save as / inspect / print — inside the floating
 * player. This block has to be installed and torn down by the view itself.
 */
describe("PipWindowView blocks the WebView2 context menu", () => {
  function dispatchContextMenu(): MouseEvent {
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(event);
    return event;
  }

  it("prevents the default menu while mounted", async () => {
    await mountView();

    expect(dispatchContextMenu().defaultPrevented).toBe(true);
  });

  it("releases document once the view unmounts", async () => {
    const view = await mountView();
    view.unmount();

    expect(dispatchContextMenu().defaultPrevented).toBe(false);
  });
});


/**
 * The top bar is the PiP window's drag HANDLE: it carries
 * `data-tauri-drag-region`, so the pointer must say "this window can be moved".
 * Two precedence rules drive the assertions below:
 *
 * 1. A `cursor` on the bar beats a `cursor` on the root, so the bar itself has
 *    to switch grab → grabbing; a root-only class would never be read while
 *    the pointer sits on the bar.
 * 2. Windows' native move loop takes the pointer anywhere on the screen, so the
 *    ROOT is what keeps `grabbing` alive once the pointer has left the bar.
 *
 * The buttons in the row are clickable affordances, not handles: Tauri's own
 * drag script skips them, and they must keep `cursor-pointer` instead of
 * inheriting the bar's grab.
 */
describe("PipWindowView top-bar drag cursor", () => {
  function topBar(): HTMLElement {
    return screen.getByTestId("pip-top-bar");
  }

  function viewRoot(): HTMLElement {
    return screen.getByRole("presentation");
  }

  function classList(element: HTMLElement): string[] {
    return element.className.split(" ");
  }

  it("shows grab on the bar and nothing on the window at rest", async () => {
    await mountView();

    expect(classList(topBar())).toContain("cursor-grab");
    expect(classList(topBar())).not.toContain("cursor-grabbing");
    expect(classList(viewRoot())).not.toContain("cursor-grabbing");
  });

  it("switches the whole window to grabbing for the duration of the press", async () => {
    await mountView();

    act(() => {
      fireEvent.pointerDown(topBar(), { button: 0 });
    });

    expect(classList(topBar())).toContain("cursor-grabbing");
    // Never both: a stale `grab` next to `grabbing` would resolve by CSS order,
    // not by the state the user is in.
    expect(classList(topBar())).not.toContain("cursor-grab");
    expect(classList(viewRoot())).toContain("cursor-grabbing");

    // The release can land outside the bar (the pointer follows the window),
    // which is why the listener is on `window` and not on the bar.
    act(() => {
      fireEvent.pointerUp(window, { button: 0 });
    });

    expect(classList(topBar())).toContain("cursor-grab");
    expect(classList(viewRoot())).not.toContain("cursor-grabbing");
  });

  it("clears the drag state on a button-less mousemove", async () => {
    await mountView();
    act(() => {
      fireEvent.pointerDown(topBar(), { button: 0 });
    });
    expect(classList(viewRoot())).toContain("cursor-grabbing");

    // tauri#10767: the native move loop can swallow the release, so a move with
    // no button held is the fallback that ends the state. Without it the window
    // would keep the `grabbing` arrow after the drag is over.
    act(() => {
      fireEvent.mouseMove(window, { buttons: 0 });
    });

    expect(classList(topBar())).toContain("cursor-grab");
    expect(classList(viewRoot())).not.toContain("cursor-grabbing");
  });

  it("leaves the return and close buttons clickable, not draggable", async () => {
    await mountView();

    for (const name of [en.player.pip.return_to_player, en.player.pip.close]) {
      const button = screen.getByRole("button", { name });
      act(() => {
        fireEvent.pointerDown(button, { button: 0 });
      });

      // Tauri skips clickable elements in its drag script, so a press here must
      // not put the window into the drag state either.
      expect(classList(viewRoot())).not.toContain("cursor-grabbing");
      // Preflight gives buttons no cursor of their own, so the explicit class
      // is the only thing between the button and the bar's grab.
      expect(classList(button)).toContain("cursor-pointer");
      expect(classList(button)).not.toContain("cursor-grab");
      expect(classList(button)).not.toContain("cursor-grabbing");
    }
  });

  it("ignores a non-primary press", async () => {
    await mountView();

    act(() => {
      fireEvent.pointerDown(topBar(), { button: 2 });
    });

    // A right press opens no move loop, so it must not leave the window stuck
    // in `grabbing`.
    expect(classList(topBar())).toContain("cursor-grab");
    expect(classList(viewRoot())).not.toContain("cursor-grabbing");
  });

  it("keeps the native drag region on the bar and on the title", async () => {
    await mountView();
    await publish({ title: "Video" });

    const bar = topBar();
    expect(bar.getAttribute("data-tauri-drag-region")).not.toBeNull();
    // The identical attribute on the title span is what makes the title itself
    // draggable; neither may be replaced by a JS drag implementation.
    const title = screen.getByTitle("Video");
    expect(bar.contains(title)).toBe(true);
    expect(title.getAttribute("data-tauri-drag-region")).not.toBeNull();
  });
});
