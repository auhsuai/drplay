// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSkipSegment } from "../../../utils/skipSegments/types";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../../../store/skipSegmentsStore";
import { PLAYER_COMMAND_IDS, type PlayerCommandContext } from "../ids";
import { COMMAND_DEFINITIONS } from "../definitions";
import { findCommandForEvent } from "../registry";
import {
  SKIP_COMMANDS,
  hasSkipPromptTarget,
  interactiveFocusOwnsEnter,
} from "./skip";
import { setKeyboardCardNavigationEnabled } from "../../../utils/keyboardCardNavigationSetting";

// The command reaches the engine through the module-level `skipPromptNow`, so a
// recording fake for `seek` is enough to prove whether anything moved.
const { audioMock } = vi.hoisted(() => ({
  audioMock: { seek: vi.fn() },
}));

vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

// Imported (transitively) by the hook module; mocking it keeps jsdom away from
// IndexedDB, which this file never exercises.
vi.mock("../../../utils/skipSegments/repository", () => ({
  SKIP_SEGMENTS_CHANGED_EVENT: "skip-segments-changed",
  resolveSegmentsForTrack: vi.fn(),
}));

vi.mock("i18next", () => ({ default: { t: (key: string) => `t:${key}` } }));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../../player/playerUiBus", () => ({ emitPlayerUi: vi.fn() }));

/**
 * The one skip command. Resolved through the registry (not the array literal)
 * so the assertions below exercise the command the app actually runs, and
 * narrowed once here instead of at every use.
 */
const SKIP_COMMAND = (() => {
  const command = COMMAND_DEFINITIONS.find(
    (candidate) => candidate.id === PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
  );
  if (command === undefined) {
    throw new Error("PLAYER_SKIP_SEGMENT is not registered");
  }
  return command;
})();

function segment(): ActiveSkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    source: "file",
  };
}

function ctx(): PlayerCommandContext {
  return {
    audio: { seek: vi.fn() } as unknown as PlayerCommandContext["audio"],
    isFullscreen: false,
    toggleFullscreen: vi.fn(),
    toggleQueue: vi.fn(),
    isQueueOpen: false,
    selectTrack: vi.fn(),
    togglePlay: vi.fn(),
    next: vi.fn(),
    previous: vi.fn(),
    togglePlayMode: vi.fn(),
    setPlayMode: vi.fn(),
  };
}

function enterEvent(init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key: "Enter", ...init });
}

function focusElement(element: HTMLElement): void {
  document.body.appendChild(element);
  element.focus();
}

beforeEach(() => {
  audioMock.seek.mockReset();
  __resetSkipSegmentsStoreForTest();
  document.body.innerHTML = "";
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("skip command — registry contract", () => {
  it("is registered exactly once as a rebindable, non-locked Enter command", () => {
    expect(SKIP_COMMANDS).toHaveLength(1);
    const matching = COMMAND_DEFINITIONS.filter(
      (command) => command.id === PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
    );

    expect(matching).toHaveLength(1);
    expect(SKIP_COMMAND.shortcut).toBe("Enter");
    expect(SKIP_COMMAND.defaultBindings).toEqual([{ key: "Enter" }]);
    expect(SKIP_COMMAND.preventDefault).toBe(true);
    // Locked decision #2: Enter stays a REBINDABLE binding, so the settings
    // screen must be able to edit and remove it (`systemLocked` forbids both).
    expect(SKIP_COMMAND.systemLocked).toBeUndefined();
  });

  it("runs through the registry: Enter with body focus resolves to the skip command", () => {
    expect(document.activeElement).toBe(document.body);

    const command = findCommandForEvent(enterEvent());

    expect(command?.id).toBe(PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT);
  });

  it("rejects every modified or shifted Enter", () => {
    expect(SKIP_COMMAND.match(enterEvent({ ctrlKey: true }))).toBe(false);
    expect(SKIP_COMMAND.match(enterEvent({ altKey: true }))).toBe(false);
    expect(SKIP_COMMAND.match(enterEvent({ metaKey: true }))).toBe(false);
    expect(SKIP_COMMAND.match(enterEvent({ shiftKey: true }))).toBe(false);
  });
});

describe("skip command — the Enter collision", () => {
  it("refuses Enter while a button owns focus", () => {
    const button = document.createElement("button");
    focusElement(button);

    expect(interactiveFocusOwnsEnter()).toBe(true);
    expect(SKIP_COMMAND.match(enterEvent())).toBe(false);
    // The registry would otherwise steal the card's own Enter activation.
    expect(findCommandForEvent(enterEvent())).toBeUndefined();
  });

  it("refuses Enter while a link owns focus", () => {
    const link = document.createElement("a");
    link.href = "#";
    focusElement(link);

    expect(SKIP_COMMAND.match(enterEvent())).toBe(false);
  });

  it("refuses Enter while an ARIA option owns focus", () => {
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    option.tabIndex = 0;
    focusElement(option);

    expect(SKIP_COMMAND.match(enterEvent())).toBe(false);
  });

  it("refuses Enter on an element inside a menu item", () => {
    const item = document.createElement("div");
    item.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    item.appendChild(label);
    document.body.appendChild(item);
    // Focus lands on the container in real markup, but `closest` must also
    // catch a descendant (an icon wrapper inside the row).
    const wrapper = document.createElement("div");
    wrapper.tabIndex = 0;
    item.appendChild(wrapper);
    wrapper.focus();

    expect(interactiveFocusOwnsEnter()).toBe(true);
  });

  it("refuses Enter inside contenteditable", () => {
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;
    focusElement(editable);

    expect(SKIP_COMMAND.match(enterEvent())).toBe(false);
  });

  it("allows Enter when the body owns focus", () => {
    expect(document.activeElement).toBe(document.body);
    expect(interactiveFocusOwnsEnter()).toBe(false);
    expect(SKIP_COMMAND.match(enterEvent())).toBe(true);
  });

  it("allows Enter on a plain, non-interactive focused container", () => {
    const container = document.createElement("div");
    container.tabIndex = 0;
    focusElement(container);

    expect(interactiveFocusOwnsEnter()).toBe(false);
    expect(SKIP_COMMAND.match(enterEvent())).toBe(true);
  });

  it("allows global Enter skip while keyboard navigation is OFF even with a button focused, but keeps text inputs owning Enter", () => {
    const button = document.createElement("button");
    focusElement(button);
    expect(interactiveFocusOwnsEnter()).toBe(true);

    setKeyboardCardNavigationEnabled(false);
    try {
      expect(interactiveFocusOwnsEnter()).toBe(false);
      expect(SKIP_COMMAND.match(enterEvent())).toBe(true);
      expect(findCommandForEvent(enterEvent())?.id).toBe(
        PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
      );

      const textInput = document.createElement("input");
      textInput.type = "text";
      focusElement(textInput);
      expect(interactiveFocusOwnsEnter()).toBe(true);
      expect(SKIP_COMMAND.match(enterEvent())).toBe(false);
    } finally {
      setKeyboardCardNavigationEnabled(true);
      localStorage.clear();
    }
  });

  it("treats documentElement focus as 'nothing focused'", () => {
    // A blurred document reports body (or documentElement in some engines);
    // neither is an interactive owner, so the chord must stay available.
    (document.activeElement as HTMLElement | null)?.blur();

    expect(interactiveFocusOwnsEnter()).toBe(false);
  });
});

describe("skip command — run", () => {
  it("is a no-op without a prompt, so a stray Enter never seeks", async () => {
    expect(hasSkipPromptTarget()).toBe(false);

    await SKIP_COMMAND.run(ctx());

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("skips the open prompt to its end", async () => {
    useSkipSegmentsStore.getState().setPrompt(segment());
    expect(hasSkipPromptTarget()).toBe(true);

    await SKIP_COMMAND.run(ctx());

    expect(audioMock.seek).toHaveBeenCalledWith(20);
    expect(useSkipSegmentsStore.getState().activePrompt).toBeNull();
    expect(useSkipSegmentsStore.getState().skippedIds).toEqual(["seg-1"]);
  });

  it("still refuses to seek while an interactive element owns focus", async () => {
    // The override path (a rebound chord) bypasses `match`, so the ACTION has to
    // repeat the gate — otherwise rebinding would re-open the collision.
    useSkipSegmentsStore.getState().setPrompt(segment());
    const button = document.createElement("button");
    focusElement(button);

    await SKIP_COMMAND.run(ctx());

    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(useSkipSegmentsStore.getState().activePrompt?.id).toBe("seg-1");
  });
});
