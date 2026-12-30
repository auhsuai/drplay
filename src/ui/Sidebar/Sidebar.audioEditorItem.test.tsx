// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import en from "../../locales/en/translation.json";
import { makeQuota, baseProps } from "./testUtils";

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

describe("Sidebar audio editor item", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getDriveStorageQuota.mockResolvedValue(makeQuota());
  });
  afterEach(() => {
    cleanup();
  });

  it("renders Audio Editor next to the main tabs and switches to it", () => {
    const onTabChange = vi.fn();
    render(<Sidebar {...baseProps({ onTabChange })} />);

    const label = screen.getByText("Audio Editor");
    fireEvent.click(label.closest('[role="button"]') ?? label);

    expect(onTabChange).toHaveBeenCalledWith("Audio Editor");
  });

  it("marks Audio Editor active when its tab is selected", () => {
    render(<Sidebar {...baseProps({ activeTab: "Audio Editor" })} />);

    const label = screen.getByText("Audio Editor");
    const item = label.closest('[role="button"]');
    expect(item?.className).toContain("bg-brand-primary/10");
  });
});