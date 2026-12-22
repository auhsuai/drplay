// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TrashScreen } from "./index";
import { rowFor } from "../testUtils";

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

describe("TrashScreen flat list layout", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders flat rows with a hairline divider instead of per-row cards", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    const row = rowFor("Track 1");
    expect(row.className).toContain("h-12");
    expect(row.className).toContain("border-b");
    expect(row.className).not.toContain("rounded-xl");
    expect(row.className.split(/\s+/)).not.toContain("p-3");
  });

  it("shows the 30-day note under the title instead of the warning banner + menu", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    const note = screen.getByText("settings.trash_warning");
    expect(note.className).toContain("text-xs");
    expect(note.className).toContain("text-gray-500");
    expect(document.getElementById("trash-title")?.textContent).toBe(
      "settings.trash",
    );
    expect(screen.queryByText("settings.trash_desc")).toBeNull();
    expect(screen.queryByText("menu.select_multiple")).toBeNull();
  });

  it("falls back to — for the deleted-date and size columns when Drive returns no such fields", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    expect(screen.getAllByText("—")).toHaveLength(2);
  });

  it("keeps the row action cluster revealable by hover and keyboard focus", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    const row = rowFor("Track 1");
    expect(row.className).toContain("group");
    const actions = row.querySelector('[class*="group-hover:opacity-100"]');
    expect(actions).not.toBeNull();
    const actionsEl = actions as HTMLElement;
    expect(actionsEl.className).toContain("opacity-0");
    expect(actionsEl.className).toContain("group-focus-within:opacity-100");
    expect(
      within(row).getByRole("button", { name: "settings.restore" }),
    ).not.toBeNull();
    expect(
      within(row).getByRole("button", { name: "settings.trash_delete_item" }),
    ).not.toBeNull();
  });
});
