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

describe("Sidebar avatar fallback", () => {
  beforeEach(() => {
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getDriveStorageQuota.mockResolvedValue(makeQuota());
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the img when the profile picture loads", () => {
    render(
      <Sidebar
        {...baseProps({
          userProfile: {
            name: "Alice",
            email: "a@b.c",
            picture: "https://example.com/pic.jpg",
          },
        })}
      />,
    );
    expect(screen.getByAltText("Profile")).toBeTruthy();
    expect(screen.queryByText("A")).toBeNull();
  });

  it("replaces the img with the initial-letter fallback when the picture fails to load (onError)", () => {
    render(
      <Sidebar
        {...baseProps({
          userProfile: {
            name: "Alice",
            email: "a@b.c",
            picture: "https://example.com/pic.jpg",
          },
        })}
      />,
    );
    const img = screen.getByAltText("Profile");
    fireEvent.error(img);
    expect(screen.queryByAltText("Profile")).toBeNull();
    const letter = screen.getByText("A");
    expect(letter.className).toContain("text-brand-text");
    const letterParent = letter.parentElement;
    expect(letterParent).not.toBeNull();
    if (letterParent) {
      expect(letterParent.className).toContain("flex");
    }
  });

  it("keeps the question-mark guest avatar when not logged in", () => {
    render(<Sidebar {...baseProps({ token: null, userProfile: null })} />);
    expect(screen.getByText("?")).toBeTruthy();
    expect(screen.queryByAltText("Profile")).toBeNull();
  });

  it("renders the initial-letter fallback without an img when picture is empty (Telegram no avatar)", () => {
    render(
      <Sidebar
        {...baseProps({
          userProfile: { name: "An Nguyen", email: "@an", picture: "" },
        })}
      />,
    );
    expect(screen.queryByAltText("Profile")).toBeNull();
    expect(screen.getByText("A")).toBeTruthy();
  });

  it("resets the avatar failure fallback when the picture URL changes after refresh", () => {
    const { rerender } = render(
      <Sidebar
        {...baseProps({
          userProfile: {
            name: "An",
            email: "@an",
            picture: "https://example.com/broken.jpg",
          },
        })}
      />,
    );
    fireEvent.error(screen.getByAltText("Profile"));
    expect(screen.queryByAltText("Profile")).toBeNull();
    expect(screen.getByText("A")).toBeTruthy();

    rerender(
      <Sidebar
        {...baseProps({
          userProfile: {
            name: "An",
            email: "@an",
            picture: "data:image/jpeg;base64,BBB",
          },
        })}
      />,
    );
    expect(screen.getByAltText("Profile")).toBeTruthy();
  });
});