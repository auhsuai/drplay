// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";
import { CopyLinkMenuItem } from "./CopyLinkMenuItem";

const mocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

vi.mock("../../../utils/copyToClipboard", () => ({
  copyToClipboard: mocks.copyToClipboard,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));

const t = ((key: string) => key) as unknown as TFunction;

function renderItem(
  over: Partial<React.ComponentProps<typeof CopyLinkMenuItem>> = {},
) {
  const props = {
    fileId: "drive_track-1",
    setIsOpen: vi.fn(),
    onClose: vi.fn(),
    t,
    ...over,
  };
  render(<CopyLinkMenuItem {...props} />);
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.copyToClipboard.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe("CopyLinkMenuItem", () => {
  it("renders the copy_link row", () => {
    renderItem();

    expect(
      screen.getByRole("menuitem", { name: "menu.copy_link" }),
    ).toBeTruthy();
  });

  it("copies the Drive file URL (legacy drive_ prefix stripped), closes the menu, and toasts success", async () => {
    const props = renderItem();

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.copy_link" }));

    expect(props.setIsOpen).toHaveBeenCalledWith(false);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(mocks.copyToClipboard).toHaveBeenCalledWith(
        "https://drive.google.com/file/d/track-1/view",
      );
    });
    await waitFor(() => {
      expect(mocks.showSuccessToast).toHaveBeenCalledWith(
        "menu.copy_link_done",
      );
    });
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
  });

  it("shows the error toast (and no success toast) when the copy fails", async () => {
    mocks.copyToClipboard.mockResolvedValue(false);
    renderItem({ fileId: "track-1" });

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.copy_link" }));

    await waitFor(() => {
      expect(mocks.showErrorToast).toHaveBeenCalledWith("menu.copy_link_error");
    });
    expect(mocks.showSuccessToast).not.toHaveBeenCalled();
  });

  it("copies the folder URL when isFolder is true", async () => {
    renderItem({ fileId: "f1", isFolder: true });

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.copy_link" }));

    await waitFor(() => {
      expect(mocks.copyToClipboard).toHaveBeenCalledWith(
        "https://drive.google.com/drive/folders/f1",
      );
    });
  });

  it("renders nothing for an empty file id (no dead row)", () => {
    renderItem({ fileId: "" });

    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  });

  it("renders nothing when the id is only the legacy prefix", () => {
    renderItem({ fileId: "drive_" });

    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  });

  it("renders nothing for synthetic HHPanda ids or tracks (no fake Drive link)", () => {
    renderItem({ fileId: "hhpanda-show:tien-nghich", isFolder: true });
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
    cleanup();
    renderItem({
      fileId: "hhpanda:tien-nghich:tap-1",
      track: {
        id: "hhpanda:tien-nghich:tap-1",
        title: "Tập 1",
        artist: "",
        streamUrl: "",
        source: "hhpanda",
      },
    });
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  });

  it("does not copy anything when the id is empty", () => {
    renderItem({ fileId: "" });

    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
  });
});

describe("CopyLinkMenuItem Telegram links", () => {
  it("copies https://t.me/<username>/<messageId> for a public Telegram channel", async () => {
    const props = renderItem({
      fileId: "-1001:7",
      track: {
        id: "-1001:7",
        title: "TG",
        artist: "",
        streamUrl: "",
        source: "telegram",
        telegramUsername: "music_ch",
      },
    });

    fireEvent.click(screen.getByRole("menuitem", { name: "menu.copy_link" }));

    await waitFor(() => {
      expect(mocks.copyToClipboard).toHaveBeenCalledWith(
        "https://t.me/music_ch/7",
      );
    });
    expect(mocks.showSuccessToast).toHaveBeenCalledWith("menu.copy_link_done");
    expect(props.setIsOpen).toHaveBeenCalledWith(false);
  });

  it("renders nothing for a private/no-username Telegram track (never fabricates a link)", () => {
    renderItem({
      fileId: "-1001:7",
      track: {
        id: "-1001:7",
        title: "TG",
        artist: "",
        streamUrl: "",
        source: "telegram",
      },
    });

    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
  });
});
