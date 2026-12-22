// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrashScreen } from "./index";
import { writeDisplayFilterQuery } from "../../../utils/displayFilter";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "en" },
    t: (key: string) => key,
  }),
}));

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return Object.fromEntries(
    [
      "Trash2",
      "X",
      "RefreshCw",
      "LoaderCircle",
      "Music",
      "Folder",
      "Check",
      "Minus",
    ].map((name) => [name, Stub]),
  );
});

const mocks = vi.hoisted(() => ({
  driveApi: {
    restoreFile: vi.fn(),
    permanentlyDeleteFile: vi.fn(),
    FOLDER_MIME: "application/vnd.google-apps.folder",
  },
  getTrashedFiles: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  captureError: vi.fn(),
}));
vi.mock("../../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../../utils/drivePagination", () => ({
  getTrashedFiles: mocks.getTrashedFiles,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));
vi.mock("../../../utils/errorLog", () => ({
  captureError: mocks.captureError,
}));

const ITEMS = [
  {
    id: "good.flac",
    name: "Good Trashed.flac",
    mimeType: "audio/flac",
    size: "100",
    modifiedTime: "2026-01-02T00:00:00.000Z",
  },
  {
    id: "bad.mp3",
    name: "Bad Trashed.mp3",
    mimeType: "audio/mpeg",
    size: "200",
    modifiedTime: "2026-01-03T00:00:00.000Z",
  },
];

describe("TrashScreen display filter", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.getTrashedFiles.mockResolvedValue(ITEMS);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("filters trash rows live and hides the filtered-out item count", async () => {
    render(<TrashScreen token="test-token" onClose={vi.fn()} />);
    expect(await screen.findByText("Good Trashed.flac")).not.toBeNull();
    expect(screen.getByText("Bad Trashed.mp3")).not.toBeNull();
    expect(document.body.textContent ?? "").toContain(
      "2 settings.items_in_trash",
    );

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(screen.getByText("Good Trashed.flac")).not.toBeNull();
      expect(screen.queryByText("Bad Trashed.mp3")).toBeNull();
      expect(document.body.textContent ?? "").toContain(
        "1 settings.items_in_trash",
      );
    });
    expect(document.body.textContent ?? "").not.toContain("Bad Trashed.mp3");
    expect(document.body.textContent ?? "").not.toContain(
      "2 settings.items_in_trash",
    );

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(screen.getByText("Bad Trashed.mp3")).not.toBeNull();
    });
  });
});
