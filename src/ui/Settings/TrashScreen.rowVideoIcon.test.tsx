// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { TrashItemRow } from "./TrashItemRow";

// react-i18next has no initialized instance in the node test env, so stub
// useTranslation to return the fallback (or the key itself when absent).
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("lucide-react", () => {
  const icons = [
    "Trash2",
    "X",
    "RefreshCw",
    "LoaderCircle",
    "Music",
    "Folder",
    "Check",
    "Minus",
  ];
  // Render the className so tests can detect icon swaps (spinner vs idle).
  const Stub = (props: { className?: string }) => (
    <span className={props.className} />
  );
  return Object.fromEntries(icons.map((n) => [n, Stub]));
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
  captureError:
    vi.fn<(args: { level: string; source: string; message: string }) => void>(),
}));

vi.mock("../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../utils/drivePagination", () => ({
  getTrashedFiles: mocks.getTrashedFiles,
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: mocks.showSuccessToast,
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));






describe("TrashItemRow video icon", () => {
  const renderRow = (name: string, mimeType: string) =>
    render(
      <TrashItemRow
        item={{ id: "f1", name, mimeType }}
        isSelected={false}
        isRestoring={false}
        isDeleting={false}
        onToggle={vi.fn()}
        onRestore={vi.fn(() => Promise.resolve())}
        onDelete={vi.fn()}
      />,
    );

  afterEach(() => {
    cleanup();
  });

  it("renders the film SVG for a recognized video extension (movie.mkv)", () => {
    renderRow("movie.mkv", "video/x-matroska");
    const film = document.querySelector("svg.lucide-film");
    expect(film).not.toBeNull();
    expect(film?.getAttribute("viewBox")).toBe("0 0 24 24");
    // The film artwork is a real inline SVG, not a lucide stub: it carries
    // the rect/path artwork instead of the stub's empty span.
    expect(film?.querySelector("rect")).not.toBeNull();
  });

  it("renders Music for an audio file (song.mp3)", () => {
    renderRow("song.mp3", "audio/mpeg");
    expect(document.querySelector("svg.lucide-film")).toBeNull();
    // Music is a lucide stub in this suite: a <span> carrying the row's
    // icon class, not an svg.
    const row = screen
      .getByText("song.mp3")
      .closest('[data-testid="trash-row"]');
    expect(row?.querySelector("span.w-4")).not.toBeNull();
  });

  it("does not classify unknown or absent extensions as video", () => {
    renderRow("notes.txt", "text/plain");
    expect(document.querySelector("svg.lucide-film")).toBeNull();

    cleanup();
    renderRow("extensionless", "application/octet-stream");
    expect(document.querySelector("svg.lucide-film")).toBeNull();
  });
});

// Deleted-date fallback chain: deletedAt (exact, from the appProperties
// timestamp) → trashedTime (shared drives only) → modifiedTime (documented
// approximation) → "—". Never fabricate a timestamp.
// Zero-padded locale date, exactly as TrashItemRow.formatDeletedDate renders
// it (01/01/2026, not 1/1/2026). Kept as one expression so the assertions can
// never drift from the shipped formatter.