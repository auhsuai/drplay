// @vitest-environment jsdom
import { makeDated } from "./testUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";
import en from "../../../locales/en/translation.json";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  readListColumnsConfig,
  writeListColumnsConfig,
} from "../../../utils/listColumnsConfig";
import { act } from "@testing-library/react";

describe("FullRecentView column/metadata settings (Home surface)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  function renderRecent() {
    return render(
      <FullRecentView
        recent={[makeDated("a", "Alpha", 100), makeDated("b", "Bravo", 200)]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="token"
      />,
    );
  }

  it("opens the Logs settings panel, applies changes immediately to header + rows, persists, and closes on outside click", () => {
    renderRecent();
    const cards = screen.getAllByTestId("song-card");
    expect(cards[0]?.getAttribute("data-metadata-fields")).toBe("");
    expect(cards[0]?.getAttribute("data-optional-columns")).toBe("");

    const button = screen.getByRole("button", {
      name: en.drive.columns_settings,
    });
    fireEvent.click(button);
    const panel = screen.getByRole("dialog", {
      name: en.drive.columns_settings,
    });
    expect(within(panel).getByText(en.drive.columns_title)).toBeTruthy();

    const metaArtist = panel.querySelector(
      '[data-scope="metadata"][data-field="artist"]',
    ) as HTMLButtonElement;
    fireEvent.click(metaArtist);
    expect(panel.isConnected).toBe(true);
    for (const card of screen.getAllByTestId("song-card")) {
      expect(card.getAttribute("data-metadata-fields")).toBe("artist");
    }
    expect(readListColumnsConfig().metadataFields).toEqual(["artist"]);

    fireEvent.click(
      within(panel).getByRole("button", { name: en.drive.col_slot_1 }),
    );
    fireEvent.click(
      within(panel).getByRole("button", {
        name: en.filters.fields.album.label,
      }),
    );
    expect(panel.isConnected).toBe(true);
    for (const card of screen.getAllByTestId("song-card")) {
      expect(card.getAttribute("data-optional-columns")).toBe("album");
    }
    expect(
      screen.getByRole("columnheader", {
        name: en.filters.fields.album.label,
      }),
    ).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("follows persisted config written outside the view (live hook)", () => {
    renderRecent();
    act(() => {
      writeListColumnsConfig({
        ...DEFAULT_LIST_COLUMNS_CONFIG,
        metadataFields: ["album"],
      });
    });
    for (const card of screen.getAllByTestId("song-card")) {
      expect(card.getAttribute("data-metadata-fields")).toBe("album");
    }
  });
});
