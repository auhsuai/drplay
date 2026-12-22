// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { TrashScreen } from "./index";
import { rowFor, rowCheckbox, selectRow } from "../testUtils";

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

type TrashItemInput = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  trashedTime?: string;
  appProperties?: Record<string, string>;
};

type DeferredCall = {
  resolve: (value: TrashItemInput[]) => void;
  reject: (err: unknown) => void;
};

let deferredCalls: DeferredCall[] = [];

// Keep the fetch pending until the test resolves it, so isLoading stays true
// and the skeleton branch remains on screen.
function installGetTrashedFilesMock() {
  mocks.getTrashedFiles.mockImplementation(
    () =>
      new Promise<TrashItemInput[]>((resolve, reject) => {
        deferredCalls.push({ resolve, reject });
      }),
  );
}

async function renderWithItems(items: TrashItemInput[], onClose = vi.fn()) {
  const view = render(<TrashScreen token="test-token" onClose={onClose} />);
  await waitFor(() => {
    expect(deferredCalls).toHaveLength(1);
  });
  await act(async () => {
    const call = deferredCalls[0];
    if (call === undefined) throw new Error("expected deferred call");
    call.resolve(items);
    await Promise.resolve();
  });
  await screen.findByText(items[0]?.name ?? "");
  return { onClose, ...view };
}

describe("TrashItemRow semantics (checkbox replaces the row-as-button toggle)", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
  });

  it("rows are neither buttons nor tab stops; the checkbox carries the toggle", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    expect(screen.queryByRole("button", { name: "Track 1" })).toBeNull();
    const row = rowFor("Track 1");
    expect(row.getAttribute("role")).toBeNull();
    expect(row.getAttribute("tabindex")).toBeNull();
    expect(rowCheckbox("Track 1")).not.toBeNull();
  });

  it("clicking a row checkbox selects exactly that row", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
      { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
    ]);

    selectRow("Track 1");

    expect(screen.getByText("1 common.selected")).not.toBeNull();
    expect(rowCheckbox("Track 1").checked).toBe(true);
    expect(rowCheckbox("Track 2").checked).toBe(false);
  });
});
