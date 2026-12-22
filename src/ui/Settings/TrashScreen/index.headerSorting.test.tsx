// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { TrashScreen } from "./index";
import { rowCheckbox, selectRow } from "../testUtils";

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

const deletedDate = (raw: string | Date): string =>
  new Date(raw).toLocaleDateString(undefined, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

describe("Trash header sorting", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
  });

  it("clicking Name applies ascending (its default), clicking again toggles to descending (aria-sort)", async () => {
    await renderWithItems([
      { id: "f1", name: "Zed.mp3", mimeType: "audio/mpeg" },
      { id: "f2", name: "Alpha.mp3", mimeType: "audio/mpeg" },
    ]);

    // Default state: Date added is the active column (desc default), so Name
    // reports "none" initially. aria-sort lives on the columnheader wrapper.
    const nameColumn = screen
      .getByRole("button", { name: "settings.trash_col_name" })
      .closest('[role="columnheader"]');

    // Clicking Name applies its default direction (asc).
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    expect(nameColumn?.getAttribute("aria-sort")).toBe("ascending");

    // Clicking the active column toggles direction.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    expect(nameColumn?.getAttribute("aria-sort")).toBe("descending");

    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    expect(nameColumn?.getAttribute("aria-sort")).toBe("ascending");
  });

  it("Date column is active by default with aria-sort descending; other columns report none", async () => {
    await renderWithItems([
      { id: "f1", name: "Track.mp3", mimeType: "audio/mpeg" },
    ]);

    // Initial state: Date added is the active column (desc default per spec
    // §3.1); Name and Size report "none".
    const ariaSortOf = (label: string): string | null =>
      screen
        .getByRole("button", { name: label })
        .closest('[role="columnheader"]')
        ?.getAttribute("aria-sort") ?? null;
    expect(ariaSortOf("settings.trash_col_date_added")).toBe("descending");
    expect(ariaSortOf("settings.trash_col_name")).toBe("none");
    expect(ariaSortOf("settings.trash_col_size")).toBe("none");

    // Clicking Name activates it with its default (asc) and deactivates Date.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    expect(ariaSortOf("settings.trash_col_name")).toBe("ascending");
    expect(ariaSortOf("settings.trash_col_date_added")).toBe("none");
  });

  it("orders rows by the chosen column: Date-added desc by default, toggle flips, Name applies asc", async () => {
    const alpha = "2026-02-01T00:00:00.000Z";
    const omega = "2026-02-03T00:00:00.000Z";
    const alphaDate = deletedDate(alpha);
    const omegaDate = deletedDate(omega);
    await renderWithItems([
      {
        id: "f1",
        name: "Alpha.mp3",
        mimeType: "audio/mpeg",
        appProperties: { deletedByDrPlayAt: alpha },
      },
      {
        id: "f2",
        name: "Omega.mp3",
        mimeType: "audio/mpeg",
        appProperties: { deletedByDrPlayAt: omega },
      },
    ]);

    // Default state is Date-added descending (newest first): Omega (Feb 3)
    // renders before Alpha (Feb 1) without any click.
    const initial = screen.getAllByTestId("trash-row");
    expect(initial[0]?.textContent).toContain(omegaDate);
    expect(initial[1]?.textContent).toContain(alphaDate);

    // Clicking the active Date header toggles to ascending: Alpha (Feb 1)
    // first.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_date_added" }),
    );
    const ascRows = screen.getAllByTestId("trash-row");
    expect(ascRows[0]?.textContent).toContain(alphaDate);
    expect(ascRows[1]?.textContent).toContain(omegaDate);

    // Third click toggles back to descending: Omega (Feb 3) first again.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_date_added" }),
    );
    const descRows = screen.getAllByTestId("trash-row");
    expect(descRows[0]?.textContent).toContain(omegaDate);
  });

  it("sorting does not break selection", async () => {
    await renderWithItems([
      { id: "f1", name: "Zed.mp3", mimeType: "audio/mpeg" },
      { id: "f2", name: "Alpha.mp3", mimeType: "audio/mpeg" },
    ]);

    selectRow("Zed.mp3");
    expect(screen.getByText("1 common.selected")).not.toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );

    // Selection survives the re-order.
    expect(screen.getByText("1 common.selected")).not.toBeNull();
    expect(rowCheckbox("Zed.mp3").checked).toBe(true);
  });

  it("header date labels are hidden below the sm breakpoint like the row dates", async () => {
    await renderWithItems([
      { id: "f1", name: "Track.mp3", mimeType: "audio/mpeg" },
    ]);
    const dateColumn = screen
      .getByRole("button", { name: "settings.trash_col_date_added" })
      .closest('[role="columnheader"]');
    expect(dateColumn?.className).toContain("hidden sm:block");
  });

  it("keeps the select-all checkbox in the header alongside the column labels", async () => {
    await renderWithItems([
      { id: "f1", name: "Track.mp3", mimeType: "audio/mpeg" },
    ]);
    expect(
      screen.getByRole("checkbox", { name: "settings.trash_select_all" }),
    ).not.toBeNull();
    expect(screen.getByText("settings.trash_col_name")).not.toBeNull();
  });

  it("trash date rows sort on the same effective date the rows display (fallback chain)", async () => {
    const early = "2026-01-05T00:00:00.000Z";
    const late = "2026-01-25T00:00:00.000Z";
    const earlyDate = deletedDate(early);
    const lateDate = deletedDate(late);
    await renderWithItems([
      {
        id: "f1",
        name: "Fallback-early.mp3",
        mimeType: "audio/mpeg",
        trashedTime: early,
      },
      {
        id: "f2",
        name: "Fallback-late.mp3",
        mimeType: "audio/mpeg",
        trashedTime: late,
      },
    ]);

    // Default state is Date-added descending: late (Jan 25) first — sorted
    // on the trashedTime fallback, not only on deletedAt, with no click.
    const descRows = screen.getAllByTestId("trash-row");
    expect(descRows[0]?.textContent).toContain(lateDate);
    expect(descRows[1]?.textContent).toContain(earlyDate);

    // First click toggles to ascending: early (Jan 5) first.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_date_added" }),
    );
    const ascRows = screen.getAllByTestId("trash-row");
    expect(ascRows[0]?.textContent).toContain(earlyDate);
    expect(ascRows[1]?.textContent).toContain(lateDate);
  });

  it("sorts items deleted after this feature exactly like fallback rows (deletedAt path)", async () => {
    const early = "2026-01-05T00:00:00.000Z";
    const late = "2026-01-25T00:00:00.000Z";
    const earlyDate = deletedDate(early);
    const lateDate = deletedDate(late);
    await renderWithItems([
      {
        id: "f1",
        name: "Exact-late.mp3",
        mimeType: "audio/mpeg",
        appProperties: { deletedByDrPlayAt: late },
      },
      {
        id: "f2",
        name: "Exact-early.mp3",
        mimeType: "audio/mpeg",
        appProperties: { deletedByDrPlayAt: early },
      },
    ]);

    // Default desc (no click needed): late (Jan 25) first.
    const rows = screen.getAllByTestId("trash-row");
    expect(rows[0]?.textContent).toContain(lateDate);
    expect(rows[1]?.textContent).toContain(earlyDate);
  });
});

// Slice 3 — the trash checkboxes understand Shift / Ctrl like Windows File
// Explorer. There is still no selection mode: every checkbox stays visible and
// a plain click keeps its existing additive toggle behaviour, it just also
// becomes the anchor for the next Shift range.
