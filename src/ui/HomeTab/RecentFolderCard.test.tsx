// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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
    expect(badge.className).not.toMatch(/\bbg-/);
    expect(badge.className).not.toMatch(/\brounded/);
    expect(badge.className).not.toMatch(/\bp-\d/);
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

  it("still opens the folder when the card is pinned", () => {
    const onOpenFolder = vi.fn();
    render(
      <RecentFolderCard folder={FOLDER} onOpenFolder={onOpenFolder} isPinned />,
    );

    screen.getByRole("button").click();
    expect(onOpenFolder).toHaveBeenCalledWith("folder-1", "Folder One");
  });
});
