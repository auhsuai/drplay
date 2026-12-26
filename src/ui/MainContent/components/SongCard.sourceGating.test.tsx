// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  act,
  fireEvent,
  within,
} from "@testing-library/react";
import { SongCard } from "./SongCard";

describe("SongCard root source icon and shared-context play gating", () => {
  it("renders the source icon inside the folder tile for virtual-root rows", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "telegram",
        })}
      />,
    );
    const icon = container.querySelector('[data-source="telegram"]');
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".lucide-folder")).toBeNull();
  });

  it("renders google and shared source icons for the other virtual-root rows", () => {
    const google = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "google",
        })}
      />,
    );
    expect(
      google.container.querySelector('[data-source="google"]'),
    ).not.toBeNull();
    cleanup();
    const shared = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          sourceKind: "shared",
        })}
      />,
    );
    expect(
      shared.container.querySelector('[data-source="shared"]'),
    ).not.toBeNull();
  });

  it("suppresses play in shared context when canDownload is missing or false", () => {
    const onPlay = vi.fn();
    const { container, rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: false },
        })}
        onPlay={onPlay}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    fireEvent.keyDown(container.querySelector(".cursor-pointer") as Element, {
      key: "Enter",
    });
    expect(onPlay).not.toHaveBeenCalled();

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: true },
        })}
        onPlay={onPlay}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("keeps folder navigation in shared context even without canDownload", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "folder-9",
          isFolder: true,
          trackInfo: undefined,
          capabilities: { canDownload: false },
        })}
        onOpenFolder={onOpenFolder}
        sharedContext
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onOpenFolder).toHaveBeenCalledWith("folder-9", "My Song");
  });

  it("keeps non-shared play unchanged even when capabilities deny", () => {
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          capabilities: { canDownload: false },
        })}
        onPlay={onPlay}
      />,
    );
    fireEvent.click(container.querySelector(".cursor-pointer") as Element);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });
});

describe("SongCard signed-out root rows", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a dimmed, non-openable row with the login subtitle", () => {
    const onOpenFolder = vi.fn();
    const onPlay = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "root-google",
          title: "Cộng đồng Hi-Res",
          isFolder: true,
          sourceKind: "google",
          trackInfo: undefined,
          needsLogin: true,
        })}
        onOpenFolder={onOpenFolder}
        onPlay={onPlay}
      />,
    );

    const view = within(container);
    const card = view.getByRole("button", { name: /Cộng đồng Hi-Res/ });
    expect(card.getAttribute("aria-disabled")).toBe("true");
    expect(card.className).toContain("cursor-not-allowed");
    expect(card.className).toContain("opacity-50");
    expect(card.className).toContain("group");
    // Dimming/cursor differ, but the hover lift is the same as any song card:
    // it lives on the focusable card root so the focus ring moves with it.
    expect(card.className).toContain("hover:-translate-y-1");
    const inner = card.firstElementChild as HTMLElement;
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).not.toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("active:scale-[0.98]");
    expect(view.getByText("Cộng đồng Hi-Res")).not.toBeNull();
    expect(view.getByText("drive.needs_login")).not.toBeNull();
    expect(view.queryByText("drive.folders")).toBeNull();

    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onOpenFolder).not.toHaveBeenCalled();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("keeps normal folder rows openable and shows the folder label", () => {
    const onOpenFolder = vi.fn();
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "root-google",
          title: "Root A",
          isFolder: true,
          sourceKind: "google",
          trackInfo: undefined,
        })}
        onOpenFolder={onOpenFolder}
      />,
    );

    const view = within(container);
    const card = view.getByRole("button", { name: /Root A/ });
    expect(card.getAttribute("aria-disabled")).toBeNull();
    expect(card.className).toContain("group");
    expect(card.className).toContain("hover:-translate-y-1");
    const inner = card.firstElementChild as HTMLElement;
    expect(inner.className).toContain("transition-all");
    expect(inner.className).toContain("duration-300");
    expect(inner.className).toContain("hover:shadow-md");
    expect(inner.className).not.toContain("group-hover:-translate-y-1");
    expect(inner.className).toContain("active:scale-[0.98]");
    expect(view.getByText("drive.folders")).not.toBeNull();
    fireEvent.click(card);
    expect(onOpenFolder).toHaveBeenCalledWith("root-google", "Root A");
  });
});

describe("SongCard Telegram playable tracks", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("plays on click/Enter/Space, skips Drive metadata, and shows a row menu trigger", async () => {
    const onPlay = vi.fn();
    const item = makeItem({
      id: "-1001:5",
      title: "TG Song",
      sourceKind: "telegram",
      capabilities: {
        canDownload: true,
        canEdit: false,
        canAddChildren: false,
        canDelete: false,
      },
      trackInfo: {
        id: "-1001:5",
        title: "TG Song",
        artist: "TG Artist",
        streamUrl: "",
        source: "telegram",
        size: 1234,
        durationSecs: 180,
        originalName: "tg.mp3",
        parentId: "telegram--1001",
        parentName: "Channel",
      },
    });
    const { container } = render(
      <SongCard {...baseProps} token="tok" item={item} onPlay={onPlay} />,
    );

    const card = container.querySelector(".cursor-pointer") as Element;
    fireEvent.click(card);
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    expect(onPlay).toHaveBeenCalledTimes(3);
    expect(onPlay).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "-1001:5",
        source: "telegram",
        title: "tg.mp3",
      }),
    );

    expect(screen.getByText("TG Artist")).not.toBeNull();
    expect(container.querySelector('[aria-haspopup="menu"]')).not.toBeNull();

    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    });
    const telegramCalls = mockedFetch.mock.calls.filter(
      (call) => call[0] === "-1001:5",
    );
    expect(telegramCalls).toHaveLength(0);
  });
});
