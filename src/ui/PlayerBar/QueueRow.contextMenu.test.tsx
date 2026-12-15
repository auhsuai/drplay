// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { QueueRow } from "./QueueRow";
import { getTrackMetadata } from "../../utils/metadata";
import { useAuthStore } from "../../store/authStore";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string): string => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
  initReactI18next: { type: "3rdParty", init: () => undefined },
}));

vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
  V_PLACEHOLDER: 9,
}));

// MoreMenu's playlist submenu loads playlists from IndexedDB when a track
// menu opens; the DB is out of scope here.
vi.mock("../../utils/playlists", () => ({
  getPlaylists: vi.fn(() => Promise.resolve([])),
  addTrackToPlaylist: vi.fn(() => Promise.resolve()),
}));

const mockedFetch = vi.mocked(getTrackMetadata);

const TRACK: Track = {
  id: "track-1",
  title: "Song",
  artist: "Artist",
  streamUrl: "",
  size: 1000,
  originalName: "song.mp3",
};

function metadata(over: Record<string, unknown> = {}): never {
  return {
    title: "Song",
    artist: "Unknown Artist",
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    size: 123,
    v: 9,
    outcome: "transient_failure",
    provisional: true,
    ...over,
  } as never;
}

function renderRow(overrides: Partial<Parameters<typeof QueueRow>[0]> = {}) {
  return render(
    <QueueRow
      track={TRACK}
      isCurrent={false}
      isChecked={false}
      selectionMode={false}
      onActivate={vi.fn()}
      onToggleSelected={vi.fn()}
      onRemoveFromQueue={vi.fn()}
      {...overrides}
    />,
  );
}

function menu(): HTMLElement | null {
  return document.body.querySelector('[role="menu"]');
}

function menuItemLabels(menuEl: HTMLElement): string[] {
  return within(menuEl)
    .getAllByRole("menuitem")
    .map((item) => item.textContent ?? "");
}

describe("QueueRow right-click context menu", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(metadata());
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ accessToken: null });
  });

  it("right-click mở MoreMenu tại vị trí con trỏ và preventDefault", () => {
    const onActivate = vi.fn();
    renderRow({ onActivate });
    const row = screen.getByTestId("queue-row");

    const notPrevented = fireEvent.contextMenu(row, {
      clientX: 120,
      clientY: 140,
    });

    expect(notPrevented).toBe(false);
    const opened = menu();
    expect(opened).not.toBeNull();
    expect(opened?.style.left).toBe("120px");
    expect(opened?.style.top).toBe("140px");
    // Right-click opens the menu only — it must not play/select the row.
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("nút ba chấm vẫn mở đúng menu; Escape đóng; click ra ngoài đóng; chuột phải mở lại", () => {
    renderRow();
    const row = screen.getByTestId("queue-row");
    const trigger = row.querySelector('[aria-haspopup="menu"]') as Element;
    expect(trigger).not.toBeNull();

    // Existing trigger path still opens the same menu.
    fireEvent.click(trigger);
    const fromTrigger = menu();
    expect(fromTrigger).not.toBeNull();
    const triggerItems = menuItemLabels(fromTrigger as HTMLElement);

    // Escape closes the menu.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(menu()).toBeNull();

    // Right-click opens the menu at the cursor with the same items.
    const notPrevented = fireEvent.contextMenu(row, {
      clientX: 160,
      clientY: 180,
    });
    expect(notPrevented).toBe(false);
    const fromContext = menu();
    expect(fromContext).not.toBeNull();
    expect(fromContext?.style.left).toBe("160px");
    expect(fromContext?.style.top).toBe("180px");
    expect(menuItemLabels(fromContext as HTMLElement)).toEqual(triggerItems);

    // Outside left-click closes the context-opened menu.
    fireEvent.mouseDown(document.body);
    expect(menu()).toBeNull();

    // And right-click can reopen it again after closing.
    fireEvent.contextMenu(row, { clientX: 200, clientY: 220 });
    const reopened = menu();
    expect(reopened).not.toBeNull();
    expect(reopened?.style.left).toBe("200px");
    expect(reopened?.style.top).toBe("220px");
  });

  it("right-click hàng đang phát cũng mở menu tại vị trí con trỏ", () => {
    renderRow({ isCurrent: true });
    const row = screen.getByTestId("queue-row");

    const notPrevented = fireEvent.contextMenu(row, {
      clientX: 100,
      clientY: 130,
    });

    expect(notPrevented).toBe(false);
    const opened = menu();
    expect(opened).not.toBeNull();
    expect(opened?.style.left).toBe("100px");
    expect(opened?.style.top).toBe("130px");
  });

  it("right-click trên nút ba chấm cũng mở menu tại vị trí con trỏ", () => {
    renderRow();
    const row = screen.getByTestId("queue-row");
    const trigger = row.querySelector('[aria-haspopup="menu"]') as Element;
    expect(trigger).not.toBeNull();

    const notPrevented = fireEvent.contextMenu(trigger, {
      clientX: 150,
      clientY: 170,
    });

    expect(notPrevented).toBe(false);
    const opened = menu();
    expect(opened).not.toBeNull();
    expect(opened?.style.left).toBe("150px");
    expect(opened?.style.top).toBe("170px");
  });

  it("selectionMode: menu bị ẩn nên chuột phải không mở menu và để menu gốc trình duyệt", () => {
    renderRow({ selectionMode: true });
    const row = screen.getByTestId("queue-row");

    const notPrevented = fireEvent.contextMenu(row, {
      clientX: 120,
      clientY: 140,
    });

    expect(notPrevented).toBe(true);
    expect(menu()).toBeNull();
  });
});
