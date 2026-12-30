// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Sidebar } from "./Sidebar";
import en from "../../locales/en/translation.json";
import { useAuthStore } from "../../store/authStore";
import { makeQuota, baseProps, findQuotaText } from "./testUtils";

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

describe("Sidebar storage quota visibility by active library", () => {
  const TELEGRAM_ID = "telegram:123";
  const GOOGLE_ID = "an@example.com";

  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getDriveStorageQuota.mockReset();
    mocks.getDriveStorageQuota.mockResolvedValue(makeQuota());
    mocks.captureError.mockReset();
    useAuthStore.setState({ activeAccountId: null });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useAuthStore.setState({ activeAccountId: null });
  });

  it("hides the storage bar and does not fetch quota when the active library is Telegram", () => {
    useAuthStore.setState({ activeAccountId: TELEGRAM_ID });
    render(<Sidebar {...baseProps({ token: "tok-1" })} />);

    expect(mocks.getDriveStorageQuota).not.toHaveBeenCalled();
    expect(screen.queryByTestId("storage-quota")).toBeNull();
    expect(screen.queryByTestId("storage-quota-bar")).toBeNull();
  });

  it("shows the storage bar for a Google active library", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_ID });
    render(<Sidebar {...baseProps({ token: "tok-1" })} />);

    await findQuotaText("2 GB / 15 GB");
    expect(screen.getByTestId("storage-quota")).toBeTruthy();
    expect(mocks.getDriveStorageQuota).toHaveBeenCalledWith("tok-1");
  });

  it("shows/hides immediately when switching active library and stops quota listeners while Telegram is active", async () => {
    useAuthStore.setState({ activeAccountId: GOOGLE_ID });
    render(<Sidebar {...baseProps({ token: "tok-1" })} />);

    await findQuotaText("2 GB / 15 GB");
    expect(mocks.getDriveStorageQuota).toHaveBeenCalledTimes(1);

    act(() => {
      useAuthStore.setState({ activeAccountId: TELEGRAM_ID });
    });
    expect(screen.queryByTestId("storage-quota")).toBeNull();

    // No lingering user-changed listener while Telegram is active.
    act(() => {
      window.dispatchEvent(new CustomEvent("user-changed"));
    });
    expect(mocks.getDriveStorageQuota).toHaveBeenCalledTimes(1);

    act(() => {
      useAuthStore.setState({ activeAccountId: GOOGLE_ID });
    });
    await findQuotaText("2 GB / 15 GB");
    expect(mocks.getDriveStorageQuota).toHaveBeenCalledTimes(2);
  });
});