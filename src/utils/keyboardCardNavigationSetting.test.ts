// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT,
  KEYBOARD_CARD_NAVIGATION_KEY,
  isKeyboardCardNavigationEnabled,
  setKeyboardCardNavigationEnabled,
  subscribeKeyboardCardNavigation,
} from "./keyboardCardNavigationSetting";

describe("keyboard card navigation setting", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("defaults to ON when the key is missing", () => {
    expect(KEYBOARD_CARD_NAVIGATION_KEY).toBe(
      "drplay_keyboard_card_navigation",
    );
    expect(isKeyboardCardNavigationEnabled()).toBe(true);
  });

  it("only the literal 'true' means ON", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    expect(isKeyboardCardNavigationEnabled()).toBe(false);
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "yes");
    expect(isKeyboardCardNavigationEnabled()).toBe(false);
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "true");
    expect(isKeyboardCardNavigationEnabled()).toBe(true);
  });

  it("persists and announces same-window writes after storing the value", () => {
    const seen: (string | null)[] = [];
    const listener = vi.fn(() => {
      seen.push(localStorage.getItem(KEYBOARD_CARD_NAVIGATION_KEY));
    });
    window.addEventListener(KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT, listener);

    setKeyboardCardNavigationEnabled(false);
    setKeyboardCardNavigationEnabled(true);

    window.removeEventListener(
      KEYBOARD_CARD_NAVIGATION_CHANGED_EVENT,
      listener,
    );
    expect(listener).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(["false", "true"]);
  });

  it("notifies subscribers for this window, other windows, and only its own key", () => {
    const listener = vi.fn();
    const dispose = subscribeKeyboardCardNavigation(listener);

    setKeyboardCardNavigationEnabled(false);
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "drplay_unrelated", newValue: "x" }),
    );
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: KEYBOARD_CARD_NAVIGATION_KEY,
        newValue: "true",
      }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    dispose();
    setKeyboardCardNavigationEnabled(false);
    window.dispatchEvent(
      new StorageEvent("storage", { key: KEYBOARD_CARD_NAVIGATION_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
