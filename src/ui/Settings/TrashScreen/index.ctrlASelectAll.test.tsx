// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TrashScreen } from "./index";
import { renderScreen, rowFor } from "../testUtils";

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

describe("TrashScreen Ctrl+A select all", () => {
  const NAMES = [
    "Alpha.mp3",
    "Bravo.mp3",
    "Charlie.mp3",
    "Delta.mp3",
    "Echo.mp3",
    "Foxtrot.mp3",
    "Golf.mp3",
    "Hotel.mp3",
    "India.mp3",
    "Juliet.mp3",
    "Kilo.mp3",
    "Lima.mp3",
  ];
  const ITEMS = NAMES.map((name, index) => ({
    id: `f${String(index + 1)}`,
    name,
    mimeType: "audio/mpeg",
  }));
  const FIVE = ITEMS.slice(0, 5);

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
    vi.restoreAllMocks();
  });

  function box(name: string): HTMLInputElement {
    return screen.getByRole<HTMLInputElement>("checkbox", { name });
  }

  function toggleRow(name: string, init: Modifiers = {}): void {
    const input = box(name);
    fireEvent.mouseDown(input, init);
    fireEvent.click(input, init);
  }

  function displayedNames(): string[] {
    return screen.getAllByTestId("trash-row").map((row) => {
      const checkbox = within(row).getByRole<HTMLInputElement>("checkbox");
      return checkbox.getAttribute("aria-label") ?? "";
    });
  }

  function checkedNames(): string[] {
    return displayedNames().filter((name) => box(name).checked);
  }

  function pressCtrlA(
    target: EventTarget = document.activeElement ?? window,
  ): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      key: "a",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it("selects every row in the current sorted order and anchors the first row", async () => {
    await renderWithItems(ITEMS);
    // Sort Name descending: Lima..Alpha. Ctrl+A must follow the displayed
    // order, not the fetch order, and cover the whole 12-row list.
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "settings.trash_col_name" }),
    );
    const order = displayedNames();
    expect(order[0]).toBe("Lima.mp3");
    expect(order[order.length - 1]).toBe("Alpha.mp3");

    const event = pressCtrlA();

    expect(event.defaultPrevented).toBe(true);
    expect(checkedNames()).toEqual(order);
    expect(screen.getByText("12 common.selected")).not.toBeNull();

    // Anchor = first row of the sorted list: Shift+click the 6th row selects
    // exactly rows 0..5.
    const sixth = order[5];
    if (sixth === undefined) throw new Error("expected sixth row");
    toggleRow(sixth, { shiftKey: true });
    expect(checkedNames()).toEqual(order.slice(0, 6));
  });

  it("second Ctrl+A keeps the full selection instead of clearing it and still prevents default", async () => {
    await renderWithItems(FIVE);

    const first = pressCtrlA();
    expect(first.defaultPrevented).toBe(true);
    expect(checkedNames()).toEqual(displayedNames());

    const second = pressCtrlA();

    expect(second.defaultPrevented).toBe(true);
    expect(checkedNames()).toEqual(displayedNames());
    expect(screen.getByText("5 common.selected")).not.toBeNull();
  });

  it("Ctrl+click after Ctrl+A toggles the row and moves the anchor", async () => {
    await renderWithItems(FIVE);
    pressCtrlA();
    const order = displayedNames();
    const charlie = order[2];
    if (charlie === undefined) throw new Error("expected Charlie row");

    toggleRow(charlie, { ctrlKey: true });
    expect(checkedNames()).toEqual(order.filter((name) => name !== charlie));

    // Anchor moved to Charlie: Shift+click Echo replaces with C..E.
    const echo = order[4];
    if (echo === undefined) throw new Error("expected Echo row");
    toggleRow(echo, { shiftKey: true });
    expect(checkedNames()).toEqual(order.slice(2));
  });

  it("restores the full selection after unselecting a row and resets the anchor to first", async () => {
    await renderWithItems(FIVE);
    pressCtrlA();
    const order = displayedNames();
    const charlie = order[2];
    if (charlie === undefined) throw new Error("expected Charlie row");

    toggleRow(charlie);
    expect(box(charlie).checked).toBe(false);

    pressCtrlA();
    expect(checkedNames()).toEqual(order);

    const bravo = order[1];
    if (bravo === undefined) throw new Error("expected Bravo row");
    toggleRow(bravo, { shiftKey: true });
    expect(checkedNames()).toEqual(order.slice(0, 2));
  });

  it("still selects all when focus is on a row checkbox", async () => {
    await renderWithItems(FIVE);
    const focused = box("Charlie.mp3");
    focused.focus();
    expect(document.activeElement).toBe(focused);

    const event = pressCtrlA(focused);

    expect(event.defaultPrevented).toBe(true);
    expect(checkedNames()).toEqual(displayedNames());
  });

  it("keeps selection unchanged while the confirm dialog is open and stops the event leaking", async () => {
    await renderWithItems(FIVE);
    toggleRow("Alpha.mp3");
    expect(checkedNames()).toEqual(["Alpha.mp3"]);

    await act(async () => {
      fireEvent.click(
        within(rowFor("Bravo.mp3")).getByRole("button", {
          name: "settings.trash_delete_item",
        }),
      );
      await Promise.resolve();
    });
    expect(
      screen.getByRole("dialog", { name: "settings.trash_delete_item" }),
    ).toBeTruthy();

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      const event = pressCtrlA();
      expect(event.defaultPrevented).toBe(true);
      expect(bubbleSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }

    expect(checkedNames()).toEqual(["Alpha.mp3"]);
    expect(screen.getByText("1 common.selected")).not.toBeNull();
  });

  it("keeps selection unchanged while a bulk restore is in flight and stops the event leaking", async () => {
    await renderWithItems(FIVE);
    toggleRow("Alpha.mp3");
    mocks.driveApi.restoreFile.mockImplementationOnce(
      () => new Promise<never>(() => undefined),
    );

    await act(async () => {
      fireEvent.click(screen.getByText("settings.trash_restore_selected"));
      await Promise.resolve();
    });

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      const event = pressCtrlA();
      expect(event.defaultPrevented).toBe(true);
      expect(bubbleSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }

    expect(checkedNames()).toEqual(["Alpha.mp3"]);
    expect(screen.getByText("1 common.selected")).not.toBeNull();
  });

  it("leaves Ctrl+A to the browser when focus is in a text-entry field", async () => {
    await renderWithItems(FIVE);
    const textInput = document.createElement("input");
    textInput.type = "text";
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;

    for (const target of [textInput, textarea, editable]) {
      document.body.appendChild(target);
      target.focus();
      try {
        expect(document.activeElement).toBe(target);
        const event = pressCtrlA(target);
        expect(event.defaultPrevented).toBe(false);
        expect(checkedNames()).toEqual([]);
      } finally {
        target.remove();
      }
    }
  });

  it("is a no-op on an empty list", async () => {
    renderScreen();
    await waitFor(() => {
      expect(deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      const call = deferredCalls[0];
      if (call === undefined) throw new Error("expected deferred call");
      call.resolve([]);
      await Promise.resolve();
    });
    await screen.findByText("settings.trash_empty");

    const event = pressCtrlA();

    expect(event.defaultPrevented).toBe(true);
    expect(screen.getByText("settings.trash_empty")).not.toBeNull();
    expect(screen.queryAllByText(/common\.selected/)).toHaveLength(0);
  });

  it("stops handling Ctrl+A once unmounted", async () => {
    const { unmount } = await renderWithItems(FIVE);
    unmount();

    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    try {
      const event = pressCtrlA(document.body);
      expect(event.defaultPrevented).toBe(false);
      expect(bubbleSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", bubbleSpy);
    }
  });
});
