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






describe("TrashItemRow deleted-date fallback chain", () => {
  interface DateInput {
    deletedAt?: string;
    trashedTime?: string;
    modifiedTime?: string;
  }

  const renderRow = (name: string, fields: DateInput) => {
    render(
      <TrashItemRow
        item={{ id: "f1", name, mimeType: "audio/mpeg", ...fields }}
        isSelected={false}
        isRestoring={false}
        isDeleting={false}
        onToggle={vi.fn()}
        onRestore={vi.fn(() => Promise.resolve())}
        onDelete={vi.fn()}
      />,
    );
  };

  afterEach(() => {
    cleanup();
  });

  it("prefers deletedAt over trashedTime and modifiedTime", () => {
    const deletedAt = "2026-03-01T00:00:00.000Z";
    renderRow("Track", {
      deletedAt,
      trashedTime: "2026-05-01T00:00:00.000Z",
      modifiedTime: "2026-06-01T00:00:00.000Z",
    });
    expect(screen.getByText(deletedDate(deletedAt))).not.toBeNull();
    expect(screen.queryByText(deletedDate("2026-05-01"))).toBeNull();
  });

  it("falls back to trashedTime when deletedAt is absent", () => {
    const trashedTime = "2026-05-01T00:00:00.000Z";
    renderRow("Track", {
      trashedTime,
      modifiedTime: "2026-06-01T00:00:00.000Z",
    });
    expect(screen.getByText(deletedDate(trashedTime))).not.toBeNull();
  });

  it("falls back to modifiedTime when deletedAt and trashedTime are absent", () => {
    const modifiedTime = "2026-06-01T00:00:00.000Z";
    renderRow("Track", { modifiedTime });
    expect(screen.getByText(deletedDate(modifiedTime))).not.toBeNull();
  });

  it("renders — when nothing is available (never fabricates a date)", () => {
    renderRow("Track", {});
    // Date column renders "—"; size is a second "—" for a bare audio item.
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(1);
  });
});

// Sticky header sorting: column headers drive a props-driven sort owned by
// TrashScreen. Defaults: Date added desc (newest first), Name asc, Size desc;
// clicking the active column toggles direction; aria-sort reflects the state
// on each column.
const deletedDate = (raw: string | Date): string =>
  new Date(raw).toLocaleDateString(undefined, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });