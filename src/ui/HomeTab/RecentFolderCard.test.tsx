// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RecentFolderCard } from "./RecentFolderCard";
import type { FolderVisitEntry } from "../../utils/history";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const FOLDER: FolderVisitEntry = {
  id: "folder-1",
  name: "Folder One",
  count: 3,
  lastVisited: 100,
};

afterEach(() => {
  cleanup();
});

describe("RecentFolderCard pin badge", () => {
  it("renders the Pin badge in the folder icon tile's top-right corner when pinned", () => {
    render(
      <RecentFolderCard folder={FOLDER} onOpenFolder={vi.fn()} isPinned />,
    );

    const badge = screen.getByTestId("pin-badge");
    expect(badge.className).toContain("absolute");
    expect(badge.className).toContain("top-1");
    expect(badge.className).toContain("right-1");
    expect(badge.className).toContain("pointer-events-none");
    expect(badge.className).toContain("bg-black/60");
    expect(badge.className).toContain("rounded-full");
    expect(badge.className).toContain("p-0.5");
    expect(badge.parentElement?.className).toContain("w-12");
    expect(badge.parentElement?.className).toContain("h-12");
    expect(badge.parentElement?.className).toContain("relative");
  });

  it("omits the Pin badge when unpinned", () => {
    render(
      <RecentFolderCard
        folder={FOLDER}
        onOpenFolder={vi.fn()}
        isPinned={false}
      />,
    );

    expect(screen.queryByTestId("pin-badge")).toBeNull();
  });

  it("OFF setting: card leaves the tab order, ignores Enter/Space, still opens on click", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onOpenFolder = vi.fn();
    render(<RecentFolderCard folder={FOLDER} onOpenFolder={onOpenFolder} />);
    const card = screen.getByRole("button");
    expect(card.getAttribute("tabindex")).toBe("-1");
    expect(card.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onOpenFolder).not.toHaveBeenCalled();
    fireEvent.click(card);
    expect(onOpenFolder).toHaveBeenCalledWith("folder-1", "Folder One");
    localStorage.clear();
  });

  it("still opens the folder when the card is pinned", () => {
    const onOpenFolder = vi.fn();
    render(
      <RecentFolderCard folder={FOLDER} onOpenFolder={onOpenFolder} isPinned />,
    );

    screen.getByRole("button").click();
    expect(onOpenFolder).toHaveBeenCalledWith("folder-1", "Folder One");
  });
});

describe("RecentFolderCard hover hitbox (stationary root, inner lift)", () => {
  it("root hitbox stays put; inner visual card carries the hover lift", () => {
    render(<RecentFolderCard folder={FOLDER} onOpenFolder={vi.fn()} />);
    const root = screen.getByRole("button");
    const inner = root.firstElementChild as HTMLElement | null;
    expect(root.className).toContain("group");
    expect(root.className).not.toMatch(
      /(^|\s)(?:group-hover:|hover:)?-translate-y-1(\s|$)/,
    );
    expect(inner).not.toBeNull();
    expect(inner?.className).toContain("group-hover:-translate-y-1");
    expect(inner?.className).toContain("hover:shadow-lg");
    expect(inner?.className).toContain("transition-all");
    expect(inner?.className).toContain("duration-300");
    expect(inner?.className).toContain("active:scale-[0.98]");
    expect(inner?.className).toContain("p-3.5");
  });
});
