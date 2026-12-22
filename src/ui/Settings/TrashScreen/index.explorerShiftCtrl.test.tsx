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

describe("Trash row checkbox Explorer Shift/Ctrl gestures", () => {
  const NAMES = ["A.mp3", "B.mp3", "C.mp3", "D.mp3", "E.mp3"] as const;
  const ITEMS = NAMES.map((name, index) => ({
    id: `f${String(index + 1)}`,
    name,
    mimeType: "audio/mpeg",
  }));

  type Modifiers = {
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  };

  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
  });

  function box(name: string): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("checkbox", { name });
  }

  // A real checkbox gesture: mousedown first (that is where the browser put
  // the modifier keys), then click/change. React's change event carries no
  // modifier flags, so the component records them on mousedown.
  function toggleRow(name: string, init: Modifiers = {}): void {
    const input = box(name);
    fireEvent.mouseDown(input, init);
    fireEvent.click(input, init);
  }

  function checkedNames(): string[] {
    return NAMES.filter((name) => box(name).checked);
  }

  async function renderFive(): Promise<void> {
    await renderWithItems(ITEMS);
  }

  it("plain checkbox click keeps toggling and becomes the anchor: Shift+click then spans A..E", async () => {
    await renderFive();

    toggleRow("A.mp3");
    expect(checkedNames()).toEqual(["A.mp3"]);

    toggleRow("E.mp3", { shiftKey: true });

    expect(checkedNames()).toEqual([
      "A.mp3",
      "B.mp3",
      "C.mp3",
      "D.mp3",
      "E.mp3",
    ]);
  });

  it("Shift+click replaces the selection with the backward range from the anchor", async () => {
    await renderFive();

    toggleRow("E.mp3");
    toggleRow("B.mp3", { shiftKey: true });

    expect(checkedNames()).toEqual(["B.mp3", "C.mp3", "D.mp3", "E.mp3"]);
    expect(box("A.mp3").checked).toBe(false);
  });

  it("plain and Ctrl checkbox clicks toggle additively and move the anchor", async () => {
    await renderFive();

    toggleRow("A.mp3");
    toggleRow("C.mp3", { ctrlKey: true });
    expect(checkedNames()).toEqual(["A.mp3", "C.mp3"]);

    // Anchor is C now → the range replaces the whole selection.
    toggleRow("E.mp3", { shiftKey: true });
    expect(checkedNames()).toEqual(["C.mp3", "D.mp3", "E.mp3"]);
  });

  it("Ctrl+Shift+click adds the range and keeps rows outside it selected", async () => {
    await renderFive();

    toggleRow("C.mp3");
    toggleRow("A.mp3", { shiftKey: true }); // {A,B,C}, anchor C
    expect(checkedNames()).toEqual(["A.mp3", "B.mp3", "C.mp3"]);

    toggleRow("E.mp3", { ctrlKey: true, shiftKey: true });

    expect(checkedNames()).toEqual([
      "A.mp3",
      "B.mp3",
      "C.mp3",
      "D.mp3",
      "E.mp3",
    ]);
  });

  it("select all anchors the first visible row: Shift+click collapses to first..clicked", async () => {
    await renderFive();

    fireEvent.click(
      screen.getByRole("checkbox", { name: "settings.trash_select_all" }),
    );
    expect(checkedNames()).toEqual([...NAMES]);

    toggleRow("B.mp3", { shiftKey: true });

    expect(checkedNames()).toEqual(["A.mp3", "B.mp3"]);
    expect(box("C.mp3").checked).toBe(false);
  });

  it("changing the sort keeps the selection and the anchor (range follows the new order)", async () => {
    await renderFive();

    toggleRow("A.mp3");

    // Name asc (A..E) → Name desc (E..A).
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    expect(checkedNames()).toEqual(["A.mp3"]);

    // In descending order A and B are neighbours → the range is exactly A,B.
    toggleRow("B.mp3", { shiftKey: true });

    expect(checkedNames()).toEqual(["A.mp3", "B.mp3"]);
    expect(box("C.mp3").checked).toBe(false);
  });
});

// Ctrl/Cmd+A selects every row in the current sorted Trash list. Idempotent
// select-all (never a toggle), owned by the modal's window capture listener so
// the shortcut cannot leak to the surfaces mounted behind it.
