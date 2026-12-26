// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { OmniboxResultRow } from "./OmniboxResultRow";
import type { OmniboxTarget } from "../../../omnibox/resolveOmnibox";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({ t: (key: string) => resolveKey(key) ?? key }),
  };
});

const fileTarget: OmniboxTarget = {
  kind: "drive-file",
  id: "file-12345678901234567890123456",
  name: "Direct Song.mp3",
  mimeType: "audio/mpeg",
  parentId: "root",
  inRoot: false,
  shared: true,
  capabilities: { canDownload: true },
  addRoot: { id: "root", name: "Shared", source: "shared" },
};

afterEach(() => {
  cleanup();
});

describe("OmniboxResultRow", () => {
  it("renders no custom play button; row click/Enter/Space activate once; add-to-root does not activate", () => {
    const onActivate = vi.fn();
    const onAddToRoot = vi.fn();
    render(
      <OmniboxResultRow
        target={fileTarget}
        errorCode={null}
        onActivate={onActivate}
        onAddToRoot={onAddToRoot}
      />,
    );

    expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.play })).toBeNull();

    const row = screen.getByRole("button", { name: "Direct Song.mp3" });
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });
    expect(onActivate).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByTestId("omnibox-add-root-button"));
    expect(onAddToRoot).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledTimes(3);
  });

  it("ignores Enter/Space bubbling from a nested element", () => {
    const onActivate = vi.fn();
    const onAddToRoot = vi.fn();
    render(
      <OmniboxResultRow
        target={fileTarget}
        errorCode={null}
        onActivate={onActivate}
        onAddToRoot={onAddToRoot}
      />,
    );

    fireEvent.keyDown(screen.getByRole("heading"), { key: "Enter" });
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("OFF setting: row leaves the tab order, ignores Enter/Space, still activates on click", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "false");
    const onActivate = vi.fn();
    render(
      <OmniboxResultRow
        target={fileTarget}
        errorCode={null}
        onActivate={onActivate}
        onAddToRoot={vi.fn()}
      />,
    );
    const row = screen.getByRole("button", { name: "Direct Song.mp3" });
    expect(row.getAttribute("tabindex")).toBe("-1");
    expect(row.getAttribute("data-keyboard-card-nav")).toBe("off");
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });
    expect(onActivate).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(onActivate).toHaveBeenCalledTimes(1);
    localStorage.clear();
  });

  it("renders error rows as non-actionable alerts with no play button", () => {
    const onActivate = vi.fn();
    const onAddToRoot = vi.fn();
    render(
      <OmniboxResultRow
        target={null}
        errorCode="permission"
        onActivate={onActivate}
        onAddToRoot={onAddToRoot}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(en.omnibox.error_permission);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByTestId("omnibox-play-button")).toBeNull();
    fireEvent.click(alert);
    fireEvent.keyDown(alert, { key: "Enter" });
    expect(onActivate).not.toHaveBeenCalled();
  });
});
