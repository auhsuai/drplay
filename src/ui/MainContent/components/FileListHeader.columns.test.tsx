// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { FileListHeader } from "./FileListHeader";
import { ListColumnsSettingsPanel } from "./ListColumnsSettingsPanel";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  LIST_COLUMNS_CONFIG_KEY,
  assignOptionalColumn,
  readListColumnsConfig,
  writeListColumnsConfig,
  type ListColumnsConfig,
} from "../../../utils/listColumnsConfig";

function renderHeader() {
  return render(
    <FileListHeader sortOption="modifiedTime desc" onSortChange={vi.fn()} />,
  );
}

function openPanel() {
  fireEvent.click(
    screen.getByRole("button", { name: "drive.columns_settings" }),
  );
  return screen.getByRole("dialog", { name: "drive.columns_settings" });
}

function openSlot(panel: HTMLElement, slot: 1 | 2) {
  const label = slot === 1 ? "drive.col_slot_1" : "drive.col_slot_2";
  fireEvent.click(within(panel).getByRole("button", { name: label }));
}

describe("FileListHeader columns settings panel", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders default Name + Date modified + Size and preserves the current UI", () => {
    const { container } = renderHeader();
    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((el) => el.textContent)).toEqual([
      "drive.col_name",
      "drive.col_date_modified",
      "drive.col_size",
    ]);
    expect(headers[0]?.className).toContain("flex-1");
    expect(headers[0]?.className).toContain("min-w-0");
    expect(headers[0]?.className).not.toContain("min-w-[240px]");
    expect(headers[1]?.className).toContain("w-[128px]");
    expect(headers[1]?.className).toContain("shrink-0");
    expect(headers[1]?.className).not.toContain("hidden");
    expect(headers[2]?.className).toContain("w-[88px]");
    expect(headers[2]?.className).toContain("shrink-0");
    expect(headers[2]?.className).toContain("text-right");
    expect(container.querySelector("[data-column-placeholder]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("has a Lucide Logs button at the right end of the header that opens the panel; right-click does not", () => {
    const { container } = renderHeader();
    const button = screen.getByRole("button", {
      name: "drive.columns_settings",
    });
    expect(button.querySelector(".lucide-logs")).not.toBeNull();
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    // Last child track (right end, right of Size).
    const root = container.firstElementChild as HTMLElement;
    expect(root.lastElementChild?.contains(button)).toBe(true);

    fireEvent.contextMenu(root);
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(button);
    const panel = screen.getByRole("dialog", {
      name: "drive.columns_settings",
    });
    expect(panel).not.toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(within(panel).getByText("drive.columns_title")).toBeTruthy();
    expect(within(panel).getByText("drive.metadata_title")).toBeTruthy();
  });

  it("shows Name locked/always, never offers it as a column choice or metadata field", () => {
    renderHeader();
    const panel = openPanel();
    const locked = panel.querySelector('[data-locked="name"]');
    expect(locked?.textContent).toBe("drive.col_name");
    expect(locked?.getAttribute("aria-disabled")).toBe("true");
    expect(locked?.getAttribute("title")).toBe("drive.col_name_locked");
    expect(locked?.querySelector("input, button")).toBeNull();

    openSlot(panel, 1);
    const optionLabels = within(panel)
      .getAllByRole("button")
      .map((el) => el.textContent);
    expect(optionLabels).not.toContain("drive.col_name");
    expect(panel.querySelector('[data-metadata-field="name"]')).toBeNull();
  });

  it("selects two optional columns between Name and Date and applies immediately behind the open panel", () => {
    renderHeader();
    const panel = openPanel();
    openSlot(panel, 1);
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "filters.fields.artist.label",
      }),
    );
    expect(panel.isConnected).toBe(true);
    expect(readListColumnsConfig().optionalColumns[0]).toEqual({
      field: "artist",
      visible: true,
    });

    openSlot(panel, 2);
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "filters.fields.album.label",
      }),
    );
    expect(panel.isConnected).toBe(true);

    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((el) => el.textContent)).toEqual([
      "drive.col_name",
      "filters.fields.artist.label",
      "filters.fields.album.label",
      "drive.col_date_modified",
      "drive.col_size",
    ]);
    const slot1 = screen.getByRole("columnheader", {
      name: "filters.fields.artist.label",
    });
    const slot2 = screen.getByRole("columnheader", {
      name: "filters.fields.album.label",
    });
    expect(slot1.className).toContain("w-[160px]");
    expect(slot1.className).toContain("shrink-0");
    expect(slot1.className).not.toContain("hidden");
    expect(slot2.className).toContain("w-[160px]");
    expect(slot2.className).toContain("shrink-0");
    expect(slot2.className).not.toContain("hidden");
    // Only two optional slots exist; Date + Size stay fixed.
    expect(
      panel.querySelectorAll('[aria-label^="drive.col_slot_"]'),
    ).toHaveLength(2);
  });

  it("toggling a column off removes its track entirely so Name expands; re-enabling takes the space back", () => {
    renderHeader();
    const panel = openPanel();
    openSlot(panel, 1);
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "filters.fields.artist.label",
      }),
    );
    expect(
      screen.getByRole("columnheader", {
        name: "filters.fields.artist.label",
      }).className,
    ).toContain("w-[160px]");
    const sizeBefore = screen.getByRole("columnheader", {
      name: "drive.col_size",
    }).className;

    openSlot(panel, 1);
    fireEvent.click(
      within(panel).getByRole("button", { name: "drive.col_none" }),
    );
    expect(
      document.querySelector('[data-column-placeholder="artist"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("columnheader", {
        name: "filters.fields.artist.label",
      }),
    ).toBeNull();
    const nameHeader = screen.getByRole("columnheader", {
      name: "drive.col_name",
    });
    expect(nameHeader.className).toContain("flex-1");
    expect(nameHeader.className).toContain("min-w-0");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_size" }).className,
    ).toBe(sizeBefore);

    openSlot(panel, 1);
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "filters.fields.artist.label",
      }),
    );
    const reenabled = screen.getByRole("columnheader", {
      name: "filters.fields.artist.label",
    });
    expect(reenabled.className).toContain("w-[160px]");
    expect(reenabled.className).toContain("shrink-0");
    expect(nameHeader.className).toContain("flex-1");

    const sizeToggle = panel.querySelector(
      '[data-scope="column"][data-field="size"]',
    ) as HTMLButtonElement;
    fireEvent.click(sizeToggle);
    expect(
      document.querySelector('[data-column-placeholder="size"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("columnheader", { name: "drive.col_size" }),
    ).toBeNull();
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" })
        .className,
    ).toContain("w-[128px]");
    expect(panel.isConnected).toBe(true);
  });

  it("hides disabled optional, Date modified and Size tracks completely with Name expanding", () => {
    const config: ListColumnsConfig = {
      ...DEFAULT_LIST_COLUMNS_CONFIG,
      optionalColumns: [
        { field: "artist", visible: false },
        { field: null, visible: false },
      ],
      modifiedVisible: false,
      sizeVisible: false,
    };
    writeListColumnsConfig(config);
    renderHeader();
    expect(document.querySelector("[data-column-placeholder]")).toBeNull();
    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((el) => el.textContent)).toEqual(["drive.col_name"]);
    expect(headers[0]?.className).toContain("flex-1");
    expect(headers[0]?.className).toContain("min-w-0");
    expect(document.querySelector('[data-column="artist"]')).toBeNull();
    expect(document.querySelector('[data-column="modified"]')).toBeNull();
    expect(document.querySelector('[data-column="size"]')).toBeNull();
  });

  it("enforces exclusivity: field in column is dimmed+blocked in Metadata with tooltip, and back", () => {
    renderHeader();
    const panel = openPanel();
    openSlot(panel, 1);
    fireEvent.click(
      within(panel).getByRole("button", {
        name: "filters.fields.artist.label",
      }),
    );
    const metaArtist = panel.querySelector(
      '[data-scope="metadata"][data-field="artist"]',
    ) as HTMLButtonElement;
    expect(metaArtist.disabled).toBe(true);
    expect(metaArtist.getAttribute("aria-disabled")).toBe("true");
    expect(metaArtist.getAttribute("title")).toBe("drive.col_in_column");
    expect(metaArtist.className).toContain("opacity-50");
    fireEvent.click(metaArtist);
    expect(readListColumnsConfig().metadataFields).toEqual([]);

    // Metadata selection makes the field unavailable in column choices.
    const metaGenre = panel.querySelector(
      '[data-scope="metadata"][data-field="genre"]',
    ) as HTMLButtonElement;
    fireEvent.click(metaGenre);
    expect(metaGenre.getAttribute("aria-checked")).toBe("true");
    expect(readListColumnsConfig().metadataFields).toEqual(["genre"]);

    openSlot(panel, 2);
    const genreOption = within(panel).getByRole<HTMLButtonElement>("button", {
      name: "filters.fields.genre.label",
    });
    expect(genreOption.disabled).toBe(true);
    expect(genreOption.getAttribute("title")).toBe("drive.col_in_metadata");
    expect(genreOption.className).toContain("opacity-50");
    fireEvent.click(genreOption);
    expect(readListColumnsConfig().optionalColumns[1]).toEqual({
      field: null,
      visible: false,
    });
  });

  it("hiding fixed Size allows it in the metadata line; showing it again removes it from metadata", () => {
    renderHeader();
    const panel = openPanel();
    const sizeToggle = panel.querySelector(
      '[data-scope="column"][data-field="size"]',
    ) as HTMLButtonElement;
    fireEvent.click(sizeToggle);
    expect(sizeToggle.getAttribute("aria-checked")).toBe("false");

    const metaSize = panel.querySelector(
      '[data-scope="metadata"][data-field="size"]',
    ) as HTMLButtonElement;
    expect(metaSize.disabled).toBe(false);
    fireEvent.click(metaSize);
    expect(metaSize.getAttribute("aria-checked")).toBe("true");
    expect(readListColumnsConfig().metadataFields).toEqual(["size"]);
    expect(
      document.querySelector('[data-column-placeholder="size"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("columnheader", { name: "drive.col_size" }),
    ).toBeNull();

    fireEvent.click(sizeToggle);
    expect(readListColumnsConfig().sizeVisible).toBe(true);
    expect(readListColumnsConfig().metadataFields).toEqual([]);
    expect(metaSize.disabled).toBe(true);
    expect(metaSize.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByRole("columnheader", { name: "drive.col_size" }),
    ).toBeTruthy();
  });

  it("closes on outside click and Escape, staying open across multiple changes", () => {
    renderHeader();
    let panel = openPanel();
    const metaAlbum = panel.querySelector(
      '[data-scope="metadata"][data-field="album"]',
    ) as HTMLButtonElement;
    fireEvent.click(metaAlbum);
    fireEvent.click(metaAlbum);
    expect(panel.isConnected).toBe(true);

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();

    panel = openPanel();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByRole("button", { name: "drive.columns_settings" }),
    ).toHaveFocus();
  });

  it("follows external writes and cross-window storage events live", () => {
    renderHeader();
    act(() => {
      writeListColumnsConfig(
        assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist"),
      );
    });
    expect(
      screen.getByRole("columnheader", {
        name: "filters.fields.artist.label",
      }),
    ).toBeTruthy();

    localStorage.setItem(
      LIST_COLUMNS_CONFIG_KEY,
      JSON.stringify({ ...DEFAULT_LIST_COLUMNS_CONFIG, sizeVisible: false }),
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: LIST_COLUMNS_CONFIG_KEY }),
      );
    });
    expect(
      document.querySelector('[data-column-placeholder="size"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("columnheader", { name: "drive.col_size" }),
    ).toBeNull();
  });
});

describe("ListColumnsSettingsPanel direct contract", () => {
  afterEach(() => {
    cleanup();
  });

  it("calls onChange with canonical exclusivity transforms", () => {
    const onChange = vi.fn<(config: ListColumnsConfig) => void>();
    render(
      <ListColumnsSettingsPanel
        config={DEFAULT_LIST_COLUMNS_CONFIG}
        onChange={onChange}
      />,
    );
    fireEvent.click(
      document.querySelector(
        '[data-scope="metadata"][data-field="bitrate"]',
      ) as HTMLElement,
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]?.metadataFields).toEqual(["bitrate"]);
  });
});
