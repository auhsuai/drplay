import { useCallback, useEffect, useId, useRef, useState } from "react";
import { LoaderCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "../components/ModalPortal";
import { captureError } from "../../utils/errorLog";
import {
  HHPANDA_GATE_SHORTCUT_EVENT,
  isHhpandaGateEnabled,
  setHhpandaGateEnabled,
  subscribeHhpandaGate,
  verifyHhpandaGateKey,
} from "../../utils/hhpandaGate";

const LOG_SOURCE = "hhpandaGate";
const CONFIRM_BUTTON_CLASS =
  "px-5 py-2.5 text-sm font-medium text-white bg-brand-primary hover:bg-brand-hover rounded-xl transition-colors shadow-sm active:scale-95 disabled:opacity-50 flex items-center gap-2";
const CANCEL_BUTTON_CLASS =
  "px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors disabled:opacity-50";
const KEY_INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";

type GateDialog = "closed" | "key" | "confirm-off";

/**
 * Hidden HHPanda gate. Rust registers the Super+Shift+K global shortcut and
 * emits HHPANDA_GATE_SHORTCUT_EVENT; this dialog owns the key entry and the
 * confirm-to-disable step. Mounted once at AppShell level.
 */
export function HhpandaGateDialog() {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<GateDialog>("closed");
  const verifyAttemptRef = useRef(0);

  const [dialog, setDialog] = useState<GateDialog>("closed");
  const [keyInput, setKeyInput] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [focusNonce, setFocusNonce] = useState(0);
  const [gateEnabled, setGateEnabled] = useState<boolean>(() =>
    isHhpandaGateEnabled(),
  );

  // Keep the dialog wording in sync with the gate state (enable vs disable).
  useEffect(() => {
    return subscribeHhpandaGate(() => {
      setGateEnabled(isHhpandaGateEnabled());
    });
  }, []);

  const moveToDialog = useCallback((next: GateDialog): void => {
    dialogRef.current = next;
    setDialog(next);
  }, []);

  const openKeyDialog = useCallback((): void => {
    if (dialogRef.current === "confirm-off") return;
    if (dialogRef.current === "key") {
      // Already open: focus it instead of stacking a second dialog.
      setFocusNonce((nonce) => nonce + 1);
      return;
    }
    verifyAttemptRef.current += 1;
    setKeyInput("");
    setErrorMessage(null);
    setVerifying(false);
    setGateEnabled(isHhpandaGateEnabled());
    moveToDialog("key");
  }, [moveToDialog]);

  const closeKeyDialog = useCallback((): void => {
    verifyAttemptRef.current += 1;
    setKeyInput("");
    setErrorMessage(null);
    setVerifying(false);
    moveToDialog("closed");
  }, [moveToDialog]);

  // Subscribe to the backend shortcut event. Failures are logged, never thrown:
  // the app keeps working without the shortcut (e.g. plain browser dev).
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    const reportFailure = (label: string, error: unknown): void => {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `${label}: ${error instanceof Error ? error.message : "unknown"}`,
      });
    };
    const stopListeningSafely = (stop: UnlistenFn): void => {
      try {
        const maybeAsyncStop: () => unknown = stop;
        Promise.resolve(maybeAsyncStop()).catch((error: unknown) => {
          reportFailure("unlisten-failed", error);
        });
      } catch (error: unknown) {
        reportFailure("unlisten-failed", error);
      }
    };

    void listen<unknown>(HHPANDA_GATE_SHORTCUT_EVENT, () => {
      openKeyDialog();
    })
      .then((stopListening) => {
        if (disposed) {
          stopListeningSafely(stopListening);
          return;
        }
        unlisten = stopListening;
      })
      .catch((error: unknown) => {
        reportFailure("listen-failed", error);
      });

    return () => {
      disposed = true;
      const stopListening = unlisten;
      if (stopListening !== undefined) stopListeningSafely(stopListening);
    };
  }, [openKeyDialog]);

  // Focus the key input on open and on repeated shortcut presses.
  useEffect(() => {
    if (dialog !== "key") return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [dialog, focusNonce]);

  // Escape cancels key entry (window capture so layers behind stay inert).
  useEffect(() => {
    if (dialog !== "key") return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeKeyDialog();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [dialog, closeKeyDialog]);

  const handleSubmit = async (): Promise<void> => {
    if (verifying) return;
    const attempt = verifyAttemptRef.current + 1;
    verifyAttemptRef.current = attempt;
    if (keyInput.trim().length === 0) {
      setErrorMessage(t("hhpanda_gate.invalid_key"));
      return;
    }
    setVerifying(true);
    setErrorMessage(null);
    const valid = await verifyHhpandaGateKey(keyInput);
    if (attempt !== verifyAttemptRef.current || dialogRef.current !== "key") {
      return;
    }
    setVerifying(false);
    if (!valid) {
      setErrorMessage(t("hhpanda_gate.invalid_key"));
      return;
    }
    // Drop the plaintext from component state as soon as it is checked.
    setKeyInput("");
    if (isHhpandaGateEnabled()) {
      moveToDialog("confirm-off");
    } else {
      setHhpandaGateEnabled(true);
      moveToDialog("closed");
    }
  };

  const closeConfirmOff = (): void => {
    moveToDialog("closed");
  };

  const confirmDisable = (): void => {
    setHhpandaGateEnabled(false);
    moveToDialog("closed");
  };

  return (
    <>
      {dialog === "key" && (
        <ModalPortal>
          <div
            className={`${MODAL_BACKDROP_CLASS} px-4`}
            role="presentation"
            onClick={(event) => {
              if (event.target === event.currentTarget && !verifying) {
                closeKeyDialog();
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
            >
              <div className="flex items-center justify-between">
                <h3
                  id={titleId}
                  className="text-lg font-bold text-gray-900 dark:text-white"
                >
                  {t("hhpanda_gate.key_dialog_title")}
                </h3>
                <button
                  type="button"
                  onClick={closeKeyDialog}
                  disabled={verifying}
                  aria-label={t("common.close")}
                  className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <p className="text-gray-500 dark:text-gray-400 text-sm">
                {t(
                  gateEnabled
                    ? "hhpanda_gate.key_dialog_body_disable"
                    : "hhpanda_gate.key_dialog_body_enable",
                )}
              </p>

              <form
                autoComplete="off"
                className="flex flex-col gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSubmit();
                }}
              >
                <div>
                  <label
                    htmlFor={inputId}
                    className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5"
                  >
                    {t("hhpanda_gate.key_label")}
                  </label>
                  <input
                    id={inputId}
                    ref={inputRef}
                    type="password"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={keyInput}
                    onChange={(event) => {
                      setKeyInput(event.target.value);
                      if (errorMessage !== null) setErrorMessage(null);
                    }}
                    className={KEY_INPUT_CLASS}
                  />
                </div>

                {errorMessage && (
                  <p role="alert" className="text-sm text-red-500">
                    {errorMessage}
                  </p>
                )}

                <div className="flex items-center justify-end gap-3 mt-2">
                  <button
                    type="button"
                    onClick={closeKeyDialog}
                    disabled={verifying}
                    className={CANCEL_BUTTON_CLASS}
                  >
                    {t("hhpanda_gate.cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={verifying}
                    className={CONFIRM_BUTTON_CLASS}
                  >
                    {verifying && (
                      <LoaderCircle className="w-4 h-4 animate-spin" />
                    )}
                    {t("hhpanda_gate.confirm")}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      <ConfirmDialog
        isOpen={dialog === "confirm-off"}
        title={t("hhpanda_gate.disable_confirm_title")}
        body={t("hhpanda_gate.disable_confirm_body")}
        confirmLabel={t("hhpanda_gate.disable_confirm_ok")}
        cancelLabel={t("hhpanda_gate.disable_confirm_cancel")}
        onClose={closeConfirmOff}
        onConfirm={confirmDisable}
        isOperating={false}
        confirmVariant="destructive"
      />
    </>
  );
}
