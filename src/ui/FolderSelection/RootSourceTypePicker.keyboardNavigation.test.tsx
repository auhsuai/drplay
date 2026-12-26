// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RootSourceTypePicker } from "./RootSourceTypePicker";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const AVAILABILITY = { google: true, telegram: true, shared: true } as const;

describe("RootSourceTypePicker keyboard card navigation setting", () => {
  it("ON: available cards are tabbable and Enter activates", () => {
    const onSelect = vi.fn();
    render(
      <RootSourceTypePicker availability={AVAILABILITY} onSelect={onSelect} />,
    );
    const card = screen.getByTestId("source-type-card-google");
    expect(card.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("google");
  });

  it("OFF: cards leave the tab order, ignore Enter, still select on click", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onSelect = vi.fn();
    render(
      <RootSourceTypePicker availability={AVAILABILITY} onSelect={onSelect} />,
    );
    const card = screen.getByTestId("source-type-card-google");
    expect(card.getAttribute("tabindex")).toBe("-1");
    expect(card.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledWith("google");
  });
});
