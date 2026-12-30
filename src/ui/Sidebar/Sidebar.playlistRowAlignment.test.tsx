// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import en from "../../locales/en/translation.json";
import { baseProps, makeQuota } from "./testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
    // Stub the plugin used by src/i18n.ts at module load (reached transitively
    // via MoreMenu → PinMenuItem → utils/pins → syncSettings → i18n).
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    "Home",
    "HardDrive",
    "Settings",
    "Heart",
    "AudioLines",
    "Plus",
    "ListMusic",
    "LogOut",
    "Gauge",
    // Pulled in by the playlist row MoreMenu (trigger + sidebarPlaylist items).
    "Ellipsis",
    "Trash2",
    "Pencil",
    "Pin",
    "PinOff",
    // DownloadToast icons (MoreMenu → DownloadToast).
    "Check",
    "CircleAlert",
    "Info",
    // DriveToTelegramDialog icons (MoreMenu → Telegram dialog).
    "Bookmark",
    "Megaphone",
    "MessageCircle",
    "Users",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

const mocks = vi.hoisted(() => ({
  getPlaylists: vi.fn(),
  createPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  getDriveStorageQuota: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
}));

vi.mock("../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  createPlaylist: mocks.createPlaylist,
  deletePlaylist: mocks.deletePlaylist,
  updatePlaylist: mocks.updatePlaylist,
}));
vi.mock("../../utils/driveApi", () => ({
  getDriveStorageQuota: mocks.getDriveStorageQuota,
  // Imported (not called) by the MoreMenu delete hook.
  deleteFile: vi.fn(),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

describe("Sidebar playlist row + button alignment", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getDriveStorageQuota.mockResolvedValue(makeQuota());
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // The label wrapper stays flex-1 with NO fixed max-width cap in both
  // states: it absorbs all free space, so the + is pinned to the row right
  // edge when expanded and glides with the label during the transition.
  // A justify-between switch (or a 160px cap) re-anchors instantly and
  // makes the + jump mid-animation.
  it("pushes the playlist + button to the row right edge via the flex-1 label when expanded", () => {
    render(<Sidebar {...baseProps({ token: "tok-1" })} />);
    const btn = screen.getByTitle("Create Playlist");
    // The button's parent is the playlist row container.
    const row = btn.parentElement;
    expect(row).not.toBeNull();
    if (row) {
      expect(row.className).not.toContain("justify-between");
      const label = row.firstElementChild;
      expect(label).not.toBeNull();
      if (label) {
        expect(label.className).toContain("flex-1");
        expect(label.className).toContain("max-w-full");
      }
    }
    // Expanded: no ml-3 spacer (the flex-1 label takes the free space).
    expect(btn.className).not.toContain("ml-3");
  });

  it("keeps the legacy collapsed layout (label collapses to max-w-0, button keeps ml-3)", () => {
    render(
      <Sidebar {...baseProps({ isSidebarOpen: false, token: "tok-1" })} />,
    );
    const btn = screen.getByTitle("Create Playlist");
    const row = btn.parentElement;
    expect(row).not.toBeNull();
    if (row) {
      expect(row.className).not.toContain("justify-between");
      const label = row.firstElementChild;
      expect(label).not.toBeNull();
      if (label) {
        expect(label.className).toContain("flex-1");
        expect(label.className).toContain("max-w-0");
      }
    }
    expect(btn.className).toContain("ml-3");
  });
});