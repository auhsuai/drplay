// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { HhpandaGateDialog } from "./HhpandaGateDialog";
import {
  HHPANDA_GATE_SHORTCUT_EVENT,
  setHhpandaGateEnabled,
} from "../../utils/hhpandaGate";
import { HHPANDA_GATE_ENABLED_KEY } from "../../utils/storageKeys";
import { captureError } from "../../utils/errorLog";

type Handler = (event: { event: string; id: number; payload: unknown }) => void;

const eventMocks = vi.hoisted(() => {
  const handlers = new Set<Handler>();
  return { handlers, listen: vi.fn() };
});

vi.mock("@tauri-apps/api/event", () => ({ listen: eventMocks.listen }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const VALID_KEY = "Gr@26Sq6%U3dG^r%m13u@@G3sgIQI*@G";

function setupBackend(): void {
  mockedInvoke.mockImplementation((_command: unknown, args: unknown) => {
    const key =
      typeof args === "object" && args !== null && "key" in args
        ? args.key
        : undefined;
    return Promise.resolve(key === VALID_KEY);
  });
}

async function fireShortcut(): Promise<void> {
  await waitFor(() => {
    expect(eventMocks.listen).toHaveBeenCalledWith(
      HHPANDA_GATE_SHORTCUT_EVENT,
      expect.any(Function),
    );
  });
  act(() => {
    for (const handler of [...eventMocks.handlers]) {
      handler({
        event: HHPANDA_GATE_SHORTCUT_EVENT,
        id: 1,
        payload: null,
      });
    }
  });
}

function submitKey(value: string): void {
  const input = screen.getByLabelText("hhpanda_gate.key_label");
  fireEvent.change(input, { target: { value } });
  const form = input.closest("form");
  if (!form) throw new Error("key input is not inside a form");
  fireEvent.submit(form);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  eventMocks.handlers.clear();
  setupBackend();
  eventMocks.listen.mockImplementation((_name: string, handler: Handler) => {
    eventMocks.handlers.add(handler);
    return Promise.resolve(() => {
      eventMocks.handlers.delete(handler);
    });
  });
});

afterEach(() => {
  cleanup();
});

describe("HhpandaGateDialog", () => {
  it("opens a password key dialog on the backend shortcut event and keeps a single dialog on repeat", async () => {
    render(<HhpandaGateDialog />);
    expect(screen.queryByRole("dialog")).toBeNull();

    await fireShortcut();

    const dialog = screen.getByRole("dialog", {
      name: "hhpanda_gate.key_dialog_title",
    });
    expect(dialog).toBeTruthy();
    const input = screen.getByLabelText("hhpanda_gate.key_label");
    expect(input.getAttribute("type")).toBe("password");
    expect(input).toHaveFocus();

    await fireShortcut();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("describes enabling the feature while the gate is off", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();
    expect(
      screen.getByText("hhpanda_gate.key_dialog_body_enable"),
    ).toBeTruthy();
    expect(
      screen.queryByText("hhpanda_gate.key_dialog_body_disable"),
    ).toBeNull();
  });

  it("describes disabling the feature while the gate is on", async () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    render(<HhpandaGateDialog />);
    await fireShortcut();
    expect(
      screen.getByText("hhpanda_gate.key_dialog_body_disable"),
    ).toBeTruthy();
    expect(
      screen.queryByText("hhpanda_gate.key_dialog_body_enable"),
    ).toBeNull();
  });

  it("updates the description when the gate state changes while the dialog is open", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();
    expect(
      screen.getByText("hhpanda_gate.key_dialog_body_enable"),
    ).toBeTruthy();

    act(() => {
      setHhpandaGateEnabled(true);
    });
    expect(
      screen.getByText("hhpanda_gate.key_dialog_body_disable"),
    ).toBeTruthy();
  });

  it("shows an inline error for an empty key without calling the backend or closing", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();

    submitKey("   ");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "hhpanda_gate.invalid_key",
    );
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "hhpanda_gate.key_dialog_title" }),
    ).toBeTruthy();
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBeNull();
  });

  it("shows an inline error for a wrong key, keeps the dialog, and never logs the key", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();

    submitKey("wrong-secret-value");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "hhpanda_gate.invalid_key",
    );
    expect(
      screen.getByRole("dialog", { name: "hhpanda_gate.key_dialog_title" }),
    ).toBeTruthy();
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBeNull();
    expect(mockedInvoke).toHaveBeenCalledWith("verify_hhpanda_gate_key", {
      key: "wrong-secret-value",
    });
    expect(JSON.stringify(mockedCaptureError.mock.calls)).not.toContain(
      "wrong-secret-value",
    );
  });

  it("enables and persists the gate when the correct key is entered while disabled", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();

    submitKey(`  ${VALID_KEY}  `);

    await waitFor(() => {
      expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBe("true");
    });
    expect(mockedInvoke).toHaveBeenCalledWith("verify_hhpanda_gate_key", {
      key: VALID_KEY,
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("asks to confirm turning off when the correct key is entered while already enabled; cancel keeps it on", async () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    render(<HhpandaGateDialog />);
    await fireShortcut();

    submitKey(VALID_KEY);

    const confirmDialog = await screen.findByRole("dialog", {
      name: "hhpanda_gate.disable_confirm_title",
    });
    expect(confirmDialog).toBeTruthy();

    // Shortcut while the confirm dialog is open must not stack a key dialog.
    await fireShortcut();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(
      screen.getByRole("dialog", {
        name: "hhpanda_gate.disable_confirm_title",
      }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "hhpanda_gate.disable_confirm_cancel",
      }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBe("true");
  });

  it("turns off and persists when confirming the disable dialog", async () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
    render(<HhpandaGateDialog />);
    await fireShortcut();

    submitKey(VALID_KEY);
    await screen.findByRole("dialog", {
      name: "hhpanda_gate.disable_confirm_title",
    });
    fireEvent.click(
      screen.getByRole("button", { name: "hhpanda_gate.disable_confirm_ok" }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBe("false");
  });

  it("submits the key on Enter inside the password field", async () => {
    const user = userEvent.setup();
    render(<HhpandaGateDialog />);
    await fireShortcut();

    const input = screen.getByLabelText("hhpanda_gate.key_label");
    await user.type(input, `${VALID_KEY}{Enter}`);

    await waitFor(() => {
      expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBe("true");
    });
  });

  it("closes the key dialog on Escape without changing the gate", async () => {
    render(<HhpandaGateDialog />);
    await fireShortcut();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(localStorage.getItem(HHPANDA_GATE_ENABLED_KEY)).toBeNull();
  });

  it("logs a warning and still renders when the event subscription fails", async () => {
    eventMocks.listen.mockRejectedValueOnce(new Error("no tauri bridge"));
    render(<HhpandaGateDialog />);

    await waitFor(() => {
      expect(mockedCaptureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "hhpandaGate",
          message: expect.stringContaining(
            "listen-failed",
          ) as unknown as string,
        }),
      );
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
