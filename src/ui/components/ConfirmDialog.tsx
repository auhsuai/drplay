import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "./ModalPortal";

/** One second per tick: the countdown is a "read this before you click" guard. */
const COUNTDOWN_TICK_MS = 1000;

/** Shared layout of the confirm button; the variant supplies the colour. */
const CONFIRM_BUTTON_BASE_CLASS =
  "px-5 py-2.5 text-sm font-medium text-white rounded-xl transition-colors shadow-sm active:scale-95 disabled:opacity-50 flex items-center gap-2";

const CONFIRM_BUTTON_VARIANT_CLASS = {
  primary: "bg-brand-primary hover:bg-brand-hover",
  destructive: "bg-red-500 hover:bg-red-600 disabled:cursor-not-allowed",
} as const;

export interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  onClose: () => void;
  onConfirm: () => void;
  isOperating: boolean;
  errorMessage?: string | undefined;
  /**
   * Opt-in safety delay: while it runs, Confirm/Cancel/Close and every other
   * exit (Escape, backdrop) are inert and the confirm label counts down.
   * Missing/0 keeps the original behaviour exactly (no number, no timer).
   */
  countdownSeconds?: number;
  /**
   * Narrows a running countdown to Confirm only: Close/Cancel/Escape/backdrop
   * still dismiss the dialog. Default false keeps the "everything inert"
   * countdown behaviour for existing callers.
   */
  countdownOnlyBlocksConfirm?: boolean;
  /**
   * Confirm button colour. "destructive" uses the app's red pair for
   * irreversible actions; default "primary" keeps brand blue.
   */
  confirmVariant?: "primary" | "destructive";
}

export function ConfirmDialog({
  isOpen,
  title,
  body,
  confirmLabel,
  cancelLabel,
  onClose,
  onConfirm,
  isOperating,
  errorMessage,
  countdownSeconds,
  countdownOnlyBlocksConfirm = false,
  confirmVariant = "primary",
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Missing/non-positive prop => 0, and then no timer is ever scheduled and
  // every guard below is a no-op: the six existing call sites keep the exact
  // behaviour they had before this prop existed.
  const fullCountdown =
    typeof countdownSeconds === "number" && countdownSeconds > 0
      ? Math.floor(countdownSeconds)
      : 0;
  const [remaining, setRemaining] = useState(fullCountdown);
  const [countdownWasOpen, setCountdownWasOpen] = useState(isOpen);

  // Reopening restarts the countdown from the top. Adjusted during render (the
  // "adjusting state during render" pattern) instead of from an effect, where a
  // synchronous setState would trip react-hooks/set-state-in-effect.
  if (countdownWasOpen !== isOpen) {
    setCountdownWasOpen(isOpen);
    if (isOpen) setRemaining(fullCountdown);
  }

  const isCounting = remaining > 0;
  const countdownGatesClose = isCounting && !countdownOnlyBlocksConfirm;

  // Chain one timeout per tick instead of a setInterval: the cleanup below then
  // covers closing AND unmounting, so no tick can outlive the dialog. A single
  // long timer would also keep firing after a reopen reset the number.
  useEffect(() => {
    if (!isOpen || remaining <= 0) return;
    const timer = window.setTimeout(() => {
      setRemaining((previous) => (previous > 0 ? previous - 1 : 0));
    }, COUNTDOWN_TICK_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isOpen, remaining]);

  // Escape cancels the dialog (unless an operation is in flight). Window
  // CAPTURE so the press cannot reach the layers behind the modal — the
  // surrounding flow also listens for Escape and must stay inert while this
  // dialog owns the key (APG dialog-modal).
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      // A countdown that gates dismissal is a deliberate "not yet": Escape
      // must not become the shortcut that skips the reading it was added for.
      if (!isOperating && !countdownGatesClose) onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [isOpen, isOperating, countdownGatesClose, onClose]);

  // APG dialog-modal focus return: remember the invoker while open, restore it
  // on close/unmount. Cleanup covers both the isOpen edge and a full unmount.
  // Skip body/html (nothing useful) and detached nodes (invoker gone).
  useEffect(() => {
    if (!isOpen) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    return () => {
      if (
        invoker &&
        invoker !== document.body &&
        invoker !== document.documentElement &&
        invoker.isConnected
      ) {
        invoker.focus();
      }
    };
  }, [isOpen]);

  // APG dialog-modal: initial focus moves to the least destructive control
  // (Cancel, never Confirm). Declared AFTER the invoker snapshot effect so the
  // snapshot still sees the real invoker instead of the Cancel button.
  useEffect(() => {
    if (isOpen) cancelRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(e) => {
          // Only close when the backdrop itself (not the dialog) is clicked.
          if (
            e.target === e.currentTarget &&
            !isOperating &&
            !countdownGatesClose
          )
            onClose();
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
              {title}
            </h3>
            <button
              onClick={onClose}
              disabled={isOperating || countdownGatesClose}
              aria-label={t("common.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="text-gray-500 dark:text-gray-400 text-sm">{body}</div>

          {errorMessage && (
            <p role="alert" className="text-sm text-red-500">
              {errorMessage}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 mt-2">
            <button
              ref={cancelRef}
              onClick={onClose}
              disabled={isOperating || countdownGatesClose}
              className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              onClick={() => {
                if (!isOperating && !isCounting) onConfirm();
              }}
              disabled={isOperating || isCounting}
              className={`${CONFIRM_BUTTON_BASE_CLASS} ${CONFIRM_BUTTON_VARIANT_CLASS[confirmVariant]}`}
            >
              {isOperating && <LoaderCircle className="w-4 h-4 animate-spin" />}
              {/* The number itself is the only visual the delay adds; at zero the
                label is byte-identical to the pre-countdown one. */}
              {isCounting
                ? `${confirmLabel} (${String(remaining)})`
                : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
