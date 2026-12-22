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

describe("TrashScreen per-row restore state (P2-05-7)", () => {
  beforeEach(() => {
    deferredCalls = [];
    vi.clearAllMocks();
    installGetTrashedFilesMock();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps row B disabled with its spinner until its own restore settles", async () => {
    render(<TrashScreen token="test-token" onClose={vi.fn()} />);
    await waitFor(() => {
      expect(deferredCalls).toHaveLength(1);
    });
    await act(async () => {
      const call = deferredCalls[0];
      if (call === undefined) throw new Error("expected deferred call");
      call.resolve([
        { id: "f1", name: "Track 1", mimeType: "audio/mpeg" },
        { id: "f2", name: "Track 2", mimeType: "audio/mpeg" },
      ]);
      await Promise.resolve();
    });
    await screen.findByText("Track 1");

    const pendingRestores = new Map<string, () => void>();
    mocks.driveApi.restoreFile.mockImplementation(
      (_token: string, id: string) =>
        new Promise((resolve) => {
          pendingRestores.set(id, () => {
            resolve({ id });
          });
        }),
    );

    const restoreButtons = screen.getAllByRole("button", {
      name: "settings.restore",
    });
    expect(restoreButtons).toHaveLength(2);
    fireEvent.click(restoreButtons[0] as HTMLElement);
    fireEvent.click(restoreButtons[1] as HTMLElement);

    const restoreButtonFor = (name: string) =>
      within(rowFor(name)).getByRole("button", { name: "settings.restore" });

    expect(restoreButtonFor("Track 1").hasAttribute("disabled")).toBe(true);
    expect(restoreButtonFor("Track 2").hasAttribute("disabled")).toBe(true);
    expect(rowFor("Track 2").querySelector(".animate-spin")).not.toBeNull();

    // Row A finishes while row B is still in flight: B keeps its own
    // spinner/disabled state instead of being reset by A's completion.
    await act(async () => {
      pendingRestores.get("f1")?.();
      await Promise.resolve();
    });

    expect(screen.queryByText("Track 1")).toBeNull();
    expect(restoreButtonFor("Track 2").hasAttribute("disabled")).toBe(true);
    expect(rowFor("Track 2").querySelector(".animate-spin")).not.toBeNull();

    await act(async () => {
      pendingRestores.get("f2")?.();
      await Promise.resolve();
    });
    expect(screen.queryByText("Track 2")).toBeNull();
  });
});
