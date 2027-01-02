// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FolderCard } from "./FolderCard";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const FOLDER = {
  id: "folder-1",
  name: "Folder One",
} as Parameters<typeof FolderCard>[0]["folder"];

describe("FolderCard keyboard card navigation setting", () => {
  it("ON: card is tabbable and Enter/Space/click open the folder", () => {
    const onClick = vi.fn();
    render(<FolderCard folder={FOLDER} onClick={onClick} />);
    const card = screen.getByRole("button");
    expect(card.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    fireEvent.click(card);
    expect(onClick).toHaveBeenCalledTimes(3);
  });

  it("OFF: card leaves the tab order, ignores Enter/Space, still clicks", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onClick = vi.fn();
    render(<FolderCard folder={FOLDER} onClick={onClick} />);
    const card = screen.getByRole("button");
    expect(card.getAttribute("tabindex")).toBe("-1");
    expect(card.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("FolderCard hover hitbox (stationary root, inner lift)", () => {
  it("root hitbox stays put; inner visual card carries the hover lift", () => {
    render(<FolderCard folder={FOLDER} onClick={vi.fn()} />);
    const root = screen.getByRole("button");
    const inner = root.firstElementChild as HTMLElement | null;
    expect(root.className).toContain("group");
    expect(root.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner).not.toBeNull();
    expect(inner?.className).toContain("group-hover:-translate-y-1");
    expect(inner?.className).toContain("hover:shadow-md");
    expect(inner?.className).toContain("transition-all");
    expect(inner?.className).toContain("duration-300");
    expect(inner?.className).toContain("bg-[#F8F9FA]");
    expect(inner?.className).toContain("p-4");
  });
});
