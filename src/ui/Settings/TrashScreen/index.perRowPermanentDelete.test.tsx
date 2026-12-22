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
import {
  rowFor,
  confirmModal,
  clickModalButton,
  confirmModalAction,
  selectRow,
} from "../testUtils";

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

describe("TrashScreen per-row permanent delete", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("confirms, permanently deletes the row and prunes it from the selection", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
      { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
    ]);
    selectRow("Track 1");
    const confirmSpy = vi.spyOn(window, "confirm");
    mocks.driveApi.permanentlyDeleteFile.mockResolvedValueOnce(true);

    await act(async () => {
      fireEvent.click(
        within(rowFor("Track 1")).getByRole("button", {
          name: "settings.trash_delete_item",
        }),
      );
      await Promise.resolve();
    });

    expect(
      within(confirmModal("settings.trash_delete_item")).getByText(
        "settings.trash_delete_confirm",
      ),
    ).toBeTruthy();
    await confirmModalAction("settings.trash_delete_item");

    // Regression: destructive flows go through the in-app dialog only.
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(mocks.driveApi.permanentlyDeleteFile).toHaveBeenCalledWith(
        "test-token",
        "f1",
      );
      expect(screen.queryByText("Track 1")).toBeNull();
    });
    expect(mocks.driveApi.permanentlyDeleteFile).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Track 2")).not.toBeNull();
    expect(screen.queryByText("settings.trash_restore_selected")).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "settings.trash_delete_item" }),
    ).toBeNull();
  });

  it("cancelled confirm -> no delete request and the row stays", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);
    const confirmSpy = vi.spyOn(window, "confirm");

    await act(async () => {
      fireEvent.click(
        within(rowFor("Track 1")).getByRole("button", {
          name: "settings.trash_delete_item",
        }),
      );
      await Promise.resolve();
    });

    clickModalButton("settings.trash_delete_item", "common.cancel");

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "settings.trash_delete_item" }),
    ).toBeNull();
    expect(mocks.driveApi.permanentlyDeleteFile).not.toHaveBeenCalled();
    expect(screen.getByText("Track 1")).not.toBeNull();
  });

  it("Escape on the confirm dialog cancels without deleting", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);

    await act(async () => {
      fireEvent.click(
        within(rowFor("Track 1")).getByRole("button", {
          name: "settings.trash_delete_item",
        }),
      );
      await Promise.resolve();
    });
    expect(
      screen.getByRole("dialog", { name: "settings.trash_delete_item" }),
    ).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(
      screen.queryByRole("dialog", { name: "settings.trash_delete_item" }),
    ).toBeNull();
    expect(mocks.driveApi.permanentlyDeleteFile).not.toHaveBeenCalled();
    expect(screen.getByText("Track 1")).not.toBeNull();
  });

  it("failure -> captureError + toast and the row stays", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);
    const confirmSpy = vi.spyOn(window, "confirm");
    mocks.driveApi.permanentlyDeleteFile.mockRejectedValueOnce(
      new Error("drive 500"),
    );

    await act(async () => {
      fireEvent.click(
        within(rowFor("Track 1")).getByRole("button", {
          name: "settings.trash_delete_item",
        }),
      );
      await Promise.resolve();
    });
    await confirmModalAction("settings.trash_delete_item");

    await waitFor(() => {
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "settings.trash_delete_error",
      );
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Track 1")).not.toBeNull();
    const loggedMessages = mocks.captureError.mock.calls
      .map((call) => call[0].message)
      .join("\n");
    expect(loggedMessages).toContain("delete-item-failed");
  });
});
