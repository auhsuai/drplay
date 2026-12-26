// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { SongCard } from "./SongCard";
import {
  KEYBOARD_CARD_NAVIGATION_KEY,
  setKeyboardCardNavigationEnabled,
} from "../../../utils/keyboardCardNavigationSetting";
import { findCommandForEvent } from "../../../player/commands/registry";

describe("SongCard keyboard card navigation setting", () => {
  beforeEach(() => {
    localStorage.clear();
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  const cardRoot = (container: HTMLElement): HTMLElement => {
    const root = container.querySelector<HTMLElement>('[role="button"]');
    if (!root) throw new Error("missing card root");
    return root;
  };

  it("ON: card stays in the tab order and Enter/Space/click activate", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const root = cardRoot(container);
    expect(root.getAttribute("tabindex")).toBe("0");
    expect(root.getAttribute("data-keyboard-card-nav")).toBeNull();

    fireEvent.keyDown(root, { key: "Enter" });
    fireEvent.keyDown(root, { key: " " });
    fireEvent.click(root);
    expect(onPlay).toHaveBeenCalledTimes(3);
  });

  it("OFF: removes the card from tab order, ignores Enter/Space, keeps clicks and disables its focus ring hook", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const root = cardRoot(container);
    expect(root.getAttribute("tabindex")).toBe("-1");
    expect(root.getAttribute("data-keyboard-card-nav")).toBe("off");

    fireEvent.keyDown(root, { key: "Enter" });
    fireEvent.keyDown(root, { key: " " });
    expect(onPlay).not.toHaveBeenCalled();

    fireEvent.click(root);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("toggling the setting live restores Tab/Enter without reload", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} onPlay={onPlay} />,
    );
    const root = cardRoot(container);
    act(() => {
      setKeyboardCardNavigationEnabled(false);
    });
    expect(root.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(root, { key: "Enter" });
    expect(onPlay).not.toHaveBeenCalled();

    act(() => {
      setKeyboardCardNavigationEnabled(true);
    });
    expect(root.getAttribute("tabindex")).toBe("0");
    expect(root.getAttribute("data-keyboard-card-nav")).toBeNull();
    fireEvent.keyDown(root, { key: "Enter" });
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("OFF does not disable global player shortcuts when a card is not focused", () => {
    localStorage.setItem(KEYBOARD_CARD_NAVIGATION_KEY, "false");
    expect(
      findCommandForEvent(new KeyboardEvent("keydown", { key: " " }))?.shortcut,
    ).toBe("Space");
    expect(
      findCommandForEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }))
        ?.shortcut,
    ).toContain("→");
  });

  it("needsLogin stays out of the tab order in both states", () => {
    const { container, rerender } = render(
      <SongCard {...baseProps} item={makeItem({ needsLogin: true })} />,
    );
    expect(cardRoot(container).getAttribute("tabindex")).toBe("-1");
    act(() => {
      setKeyboardCardNavigationEnabled(false);
    });
    rerender(<SongCard {...baseProps} item={makeItem({ needsLogin: true })} />);
    expect(cardRoot(container).getAttribute("tabindex")).toBe("-1");
  });
});
