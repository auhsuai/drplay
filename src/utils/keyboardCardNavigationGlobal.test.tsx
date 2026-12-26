// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { NavItem } from "../ui/Sidebar/NavItem";
import { OptionDropdown } from "../ui/components/OptionDropdown";
import { useKeyboardNavigationGlobalMode } from "../hooks/useKeyboardNavigationGlobalMode";
import { findCommandForEvent } from "../player/commands/registry";
import { PLAYER_COMMAND_IDS } from "../player/commands/ids";
import {
  KEYBOARD_CARD_NAVIGATION_KEY,
  applyStoredKeyboardNavigationMode,
  installKeyboardNavigationGlobalGuard,
  setKeyboardCardNavigationEnabled,
} from "./keyboardCardNavigationSetting";

function keyDown(
  target: Element,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function appendElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  document.body.appendChild(element);
  return element;
}

beforeEach(() => {
  localStorage.clear();
  applyStoredKeyboardNavigationMode();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  applyStoredKeyboardNavigationMode();
  document.body.innerHTML = "";
});

describe("global keyboard-navigation document mode", () => {
  it("sets data-keyboard-nav=off at startup from persisted OFF and removes it when ON", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    applyStoredKeyboardNavigationMode();
    expect(document.documentElement.getAttribute("data-keyboard-nav")).toBe(
      "off",
    );

    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "true");
    applyStoredKeyboardNavigationMode();
    expect(
      document.documentElement.getAttribute("data-keyboard-nav"),
    ).toBeNull();
  });

  it("updates the document mode immediately from the setter", () => {
    setKeyboardCardNavigationEnabled(false);
    expect(document.documentElement.getAttribute("data-keyboard-nav")).toBe(
      "off",
    );
    setKeyboardCardNavigationEnabled(true);
    expect(
      document.documentElement.getAttribute("data-keyboard-nav"),
    ).toBeNull();
  });

  it("hook syncs startup, live setter, cross-window storage and cleans up on unmount", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    const dispose = installKeyboardNavigationGlobalGuard();
    const { unmount } = renderHook(() => {
      useKeyboardNavigationGlobalMode();
    });

    expect(document.documentElement.getAttribute("data-keyboard-nav")).toBe(
      "off",
    );

    act(() => {
      setKeyboardCardNavigationEnabled(true);
    });
    expect(
      document.documentElement.getAttribute("data-keyboard-nav"),
    ).toBeNull();
    const button = appendElement("button");
    expect(keyDown(button, "Enter").defaultPrevented).toBe(false);

    act(() => {
      localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: KEYBOARD_CARD_NAVIGATION_KEY,
          newValue: "false",
        }),
      );
    });
    expect(document.documentElement.getAttribute("data-keyboard-nav")).toBe(
      "off",
    );
    expect(keyDown(button, "Enter").defaultPrevented).toBe(true);

    unmount();
    dispose();
    expect(
      document.documentElement.getAttribute("data-keyboard-nav"),
    ).toBeNull();
    expect(keyDown(button, "Enter").defaultPrevented).toBe(false);
  });
});

describe("global keyboard-navigation keydown guard (OFF)", () => {
  let dispose: () => void;

  beforeEach(() => {
    setKeyboardCardNavigationEnabled(false);
    dispose = installKeyboardNavigationGlobalGuard();
  });

  afterEach(() => {
    dispose();
  });

  it("blocks Tab globally with no propagation; prevents native activation keys but still lets global shortcut listeners receive them", () => {
    const button = appendElement("button");
    const bubble = vi.fn();
    window.addEventListener("keydown", bubble);

    const tab = keyDown(button, "Tab");
    expect(tab.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();

    const enter = keyDown(button, "Enter");
    expect(enter.defaultPrevented).toBe(true);
    expect(bubble).toHaveBeenCalledTimes(1);

    const space = keyDown(button, " ");
    expect(space.defaultPrevented).toBe(true);
    expect(bubble).toHaveBeenCalledTimes(2);

    // The registry ignores defaultPrevented: the same event still resolves
    // the global Space / Enter commands.
    expect(findCommandForEvent(space)?.id).toBe(
      PLAYER_COMMAND_IDS.PLAYER_PLAY_PAUSE,
    );
    expect(findCommandForEvent(enter)?.id).toBe(
      PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
    );

    window.removeEventListener("keydown", bubble);
  });

  it("blocks Enter/Space on checkbox, radio, select and range controls", () => {
    localStorage.clear();
    setKeyboardCardNavigationEnabled(false);
    const controls = [
      Object.assign(appendElement("input"), { type: "checkbox" }),
      Object.assign(appendElement("input"), { type: "radio" }),
      appendElement("select"),
      Object.assign(appendElement("input"), { type: "range" }),
      appendElement("button"),
    ];
    for (const control of controls) {
      expect(keyDown(control, "Enter").defaultPrevented).toBe(true);
      expect(keyDown(control, " ").defaultPrevented).toBe(true);
    }
  });

  it("leaves text inputs, textarea and contenteditable typing untouched", () => {
    const textInput = Object.assign(appendElement("input"), { type: "text" });
    const searchInput = Object.assign(appendElement("input"), {
      type: "search",
    });
    const numberInput = Object.assign(appendElement("input"), {
      type: "number",
    });
    const textarea = appendElement("textarea");
    const editable = appendElement("div");
    editable.setAttribute("contenteditable", "true");

    for (const target of [
      textInput,
      searchInput,
      numberInput,
      textarea,
      editable,
    ]) {
      expect(keyDown(target, "Enter").defaultPrevented).toBe(false);
      expect(keyDown(target, " ").defaultPrevented).toBe(false);
    }

    function ControlledInput() {
      const [value, setValue] = useState("");
      return (
        <input
          aria-label="type here"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      );
    }
    render(<ControlledInput />);
    const input = screen.getByLabelText<HTMLInputElement>("type here");
    fireEvent.change(input, { target: { value: "abc def" } });
    expect(input.value).toBe("abc def");
    expect(fireEvent.keyDown(input, { key: " " })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  });

  it("does not prevent keys once the setting is turned ON again", () => {
    const button = appendElement("button");
    setKeyboardCardNavigationEnabled(true);
    expect(keyDown(button, "Tab").defaultPrevented).toBe(false);
    expect(keyDown(button, "Enter").defaultPrevented).toBe(false);
    expect(keyDown(button, " ").defaultPrevented).toBe(false);
  });
});

describe("custom Enter/Space handlers honour the OFF setting", () => {
  it("native button: Tab/Enter/Space are blocked while mouse click still runs its action", () => {
    setKeyboardCardNavigationEnabled(false);
    const dispose = installKeyboardNavigationGlobalGuard();
    try {
      const onClick = vi.fn();
      render(
        <button type="button" onClick={onClick}>
          Action
        </button>,
      );
      const button = screen.getByRole("button", { name: "Action" });
      expect(keyDown(button, "Tab").defaultPrevented).toBe(true);
      expect(keyDown(button, "Enter").defaultPrevented).toBe(true);
      expect(keyDown(button, " ").defaultPrevented).toBe(true);
      expect(onClick).not.toHaveBeenCalled();
      fireEvent.click(button);
      expect(onClick).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("NavItem ignores Enter/Space when OFF but still fires onClick on click", () => {
    setKeyboardCardNavigationEnabled(false);
    const onClick = vi.fn();
    const { container } = render(
      <NavItem icon={null} label="Home" onClick={onClick} isSidebarOpen />,
    );
    const item = container.querySelector<HTMLElement>('[role="button"]');
    if (!item) throw new Error("missing nav item");
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.keyDown(item, { key: " " });
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("OptionDropdown option ignores Enter/Space when OFF but click still selects; ON Enter selects", () => {
    const onChange = vi.fn();
    const options = [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ];
    setKeyboardCardNavigationEnabled(false);
    const { rerender } = render(
      <OptionDropdown
        ariaLabel="Mode"
        value="a"
        options={options}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mode" }));
    const optionB = screen.getByRole("button", { name: "B" });
    fireEvent.keyDown(optionB, { key: "Enter" });
    fireEvent.keyDown(optionB, { key: " " });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(optionB);
    expect(onChange).toHaveBeenCalledWith("b");

    onChange.mockClear();
    setKeyboardCardNavigationEnabled(true);
    rerender(
      <OptionDropdown
        ariaLabel="Mode"
        value="a"
        options={options}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Mode" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "A" }), {
      key: "Enter",
    });
    expect(onChange).toHaveBeenCalledWith("a");
  });
});
