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






describe("TrashItemRow metadata columns", () => {
  afterEach(() => {
    cleanup();
  });

  it("formats size and modifiedTime when the row receives them", () => {
    const modifiedTime = "2026-01-02T00:00:00.000Z";
    render(
      <TrashItemRow
        item={{
          id: "f9",
          name: "Track 9",
          mimeType: "audio/mpeg",
          size: "1048576",
          modifiedTime,
        }}
        isSelected={false}
        isRestoring={false}
        isDeleting={false}
        onToggle={vi.fn()}
        onRestore={vi.fn(() => Promise.resolve())}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.getByText("1 MB")).not.toBeNull();
    expect(
      screen.getByText(
        new Date(modifiedTime).toLocaleDateString(undefined, {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        }),
      ),
    ).not.toBeNull();
  });

  it("renders — for a folder (no size) and a malformed date", () => {
    render(
      <TrashItemRow
        item={{
          id: "d1",
          name: "Folder 1",
          mimeType: "application/vnd.google-apps.folder",
          modifiedTime: "not-a-date",
        }}
        isSelected={false}
        isRestoring={false}
        isDeleting={false}
        onToggle={vi.fn()}
        onRestore={vi.fn(() => Promise.resolve())}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.getAllByText("—")).toHaveLength(2);
  });
});

// Row icon: videos are classified by the shared isVideoFile allowlist
// (src/utils/audioQuery.ts) and render the inline film SVG; every other
// non-folder keeps Music. Unknown extensions must never be classified video.