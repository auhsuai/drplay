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

describe("TrashScreen bulk operations", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("bulk restore: 1 item fails -> other items still restored + list updates only succeeded", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
      { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
    ]);
    selectRow("Track 1");
    selectRow("Track 2");
    expect(screen.getByText("2 common.selected")).toBeTruthy();

    mocks.driveApi.restoreFile.mockResolvedValueOnce({ id: "f1" });
    mocks.driveApi.restoreFile.mockRejectedValueOnce(new Error("drive 500"));

    await act(async () => {
      fireEvent.click(screen.getByText("settings.trash_restore_selected"));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.driveApi.restoreFile).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Track 1")).toBeNull();
      expect(screen.getByText("Track 2")).not.toBeNull();
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "settings.bulk_restore_error_count",
      );
    });
    expect(screen.getByText("1 common.selected")).toBeTruthy();
    expect(screen.getByText("settings.trash_delete_selected")).toBeTruthy();
    const loggedMessages = mocks.captureError.mock.calls
      .map((call) => call[0].message)
      .join("\n");
    expect(loggedMessages).toContain("bulk-restore-item-failed");
  });

  it("bulk delete: partial failure -> selection cleared only for succeeded", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
      { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
    ]);
    selectRow("Track 1");
    selectRow("Track 2");

    const confirmSpy = vi.spyOn(window, "confirm");
    mocks.driveApi.permanentlyDeleteFile.mockResolvedValueOnce(true);
    mocks.driveApi.permanentlyDeleteFile.mockRejectedValueOnce(
      new Error("drive 500"),
    );

    await act(async () => {
      fireEvent.click(screen.getByText("settings.trash_delete_selected"));
      await Promise.resolve();
    });
    expect(
      within(confirmModal("settings.trash_delete_selected")).getByText(
        "settings.confirm_bulk_delete",
      ),
    ).toBeTruthy();
    await confirmModalAction("settings.trash_delete_selected");

    await waitFor(() => {
      expect(mocks.driveApi.permanentlyDeleteFile).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Track 1")).toBeNull();
      expect(screen.getByText("Track 2")).not.toBeNull();
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "settings.bulk_delete_error_count",
      );
    });
    expect(screen.getByText("1 common.selected")).toBeTruthy();
    expect(screen.getByText("settings.trash_delete_selected")).toBeTruthy();
    const loggedMessages = mocks.captureError.mock.calls
      .map((call) => call[0].message)
      .join("\n");
    expect(loggedMessages).toContain("bulk-delete-item-failed");
    // Regression: the flow must never touch the native dialog shim again.
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("bulk delete: confirm cancelled -> no delete requests, selection kept (P2-05-3)", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
      { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
    ]);
    selectRow("Track 1");
    const confirmSpy = vi.spyOn(window, "confirm");

    await act(async () => {
      fireEvent.click(screen.getByText("settings.trash_delete_selected"));
      await Promise.resolve();
    });

    expect(
      within(confirmModal("settings.trash_delete_selected")).getByText(
        "settings.confirm_bulk_delete",
      ),
    ).toBeTruthy();
    clickModalButton("settings.trash_delete_selected", "common.cancel");

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "settings.trash_delete_selected" }),
    ).toBeNull();
    expect(mocks.driveApi.permanentlyDeleteFile).not.toHaveBeenCalled();
    expect(screen.getByText("1 common.selected")).toBeTruthy();
    expect(screen.getByText("Track 1")).not.toBeNull();
    expect(screen.getByText("Track 2")).not.toBeNull();
  });

  it("bulk delete: a double click on confirm still sends exactly one request", async () => {
    await renderWithItems([
      { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
    ]);
    selectRow("Track 1");
    mocks.driveApi.permanentlyDeleteFile.mockResolvedValue(true);

    await act(async () => {
      fireEvent.click(screen.getByText("settings.trash_delete_selected"));
      await Promise.resolve();
    });

    const button = within(
      confirmModal("settings.trash_delete_selected"),
    ).getByRole("button", { name: "common.delete" });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(mocks.driveApi.permanentlyDeleteFile).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText("Track 1")).toBeNull();
  });

  it("empty trash: partial failure -> no onClose + succeeded items removed", async () => {
    const onClose = vi.fn();
    await renderWithItems(
      [
        { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
        { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
      ],
      onClose,
    );
    const confirmSpy = vi.spyOn(window, "confirm");

    mocks.driveApi.permanentlyDeleteFile.mockResolvedValueOnce(true);
    mocks.driveApi.permanentlyDeleteFile.mockRejectedValueOnce(
      new Error("drive 500"),
    );

    await act(async () => {
      fireEvent.click(screen.getByText("settings.empty_trash"));
      await Promise.resolve();
    });
    expect(
      within(confirmModal("settings.empty_trash")).getByText(
        "settings.confirm_empty_trash",
      ),
    ).toBeTruthy();
    await confirmModalAction("settings.empty_trash");

    await waitFor(() => {
      expect(mocks.driveApi.permanentlyDeleteFile).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Track 1")).toBeNull();
      expect(screen.getByText("Track 2")).not.toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.showSuccessToast).not.toHaveBeenCalled();
      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        "settings.empty_trash_error_count",
      );
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    const loggedMessages = mocks.captureError.mock.calls
      .map((call) => call[0].message)
      .join("\n");
    expect(loggedMessages).toContain("empty-trash-item-failed");
  });
});
