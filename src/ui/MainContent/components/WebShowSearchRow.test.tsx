// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { WebShowSearchRow } from "./WebShowSearchRow";
import {
  HHPANDA_ROOT_ID,
  hhpandaShowFolderId,
} from "../../../utils/hhpandaRoot";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../../../utils/pins", () => ({
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
}));
vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderRow() {
  render(
    <WebShowSearchRow
      folderId={hhpandaShowFolderId("demo")}
      title="Demo Show"
      sourceKind="hhpanda"
      parentId={HHPANDA_ROOT_ID}
      isPinned={false}
      onSelect={() => {}}
      testId="web-show-search-row"
      dataAttributes={{ "data-hhpanda-slug": "demo" }}
    >
      <div data-testid="thumb" />
    </WebShowSearchRow>,
  );
  return screen.getByTestId("web-show-search-row");
}

describe("WebShowSearchRow keyboard context menu", () => {
  it("Shift+F10 opens the menu, Escape closes it and returns focus to the row", async () => {
    const row = renderRow();
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });

    const menu = await screen.findByRole("menu", undefined, { timeout: 5000 });
    expect(menu).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "pin_to_top" })).toBeTruthy();
    expect(document.activeElement).not.toBe(row);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("ContextMenu key opens the menu and Escape returns focus to the row", async () => {
    const row = renderRow();
    row.focus();
    fireEvent.keyDown(row, { key: "ContextMenu" });

    await screen.findByRole("menu", undefined, { timeout: 5000 });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(row);
  });
});
