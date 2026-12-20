import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { SubmitEvent } from "react";
import { Globe, LoaderCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import "flag-icons/css/flag-icons.min.css";
import { allCountries } from "country-telephone-data";
import {
  buildTelegramPhone,
  cancelTelegramLogin,
  checkTelegramPassword,
  normalizeTelegramError,
  requestTelegramCode,
  resendTelegramCode,
  signInTelegram,
  TelegramCommandError,
  type TelegramCodeRequestResult,
  type TelegramErrorCode,
  type TelegramProfile,
} from "../../utils/telegram";

export interface TelegramLoginDialogProps {
  open: boolean;
  onClose: () => void;
  onConnected: (profile: TelegramProfile) => void;
}

type Step = "phone" | "code" | "password";

type TelegramErrorKey =
  | "telegram.errors.invalid_phone"
  | "telegram.errors.invalid_code"
  | "telegram.errors.code_expired"
  | "telegram.errors.password_invalid"
  | "telegram.errors.flood_wait"
  | "telegram.errors.network"
  | "telegram.errors.sign_up_required"
  | "telegram.errors.restart_required"
  | "telegram.errors.server_error"
  | "telegram.errors.not_configured"
  | "telegram.errors.io_error"
  | "telegram.errors.generic";

const DEFAULT_COUNTRY_CODE = "+84";
const PHONE_PATTERN = /^\+\d+$/;

const LABEL_CLASS =
  "block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5";
// Verbatim from NewFolderModal (Create-a-folder dialog) so both dialogs match.
const INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";
const PRIMARY_BUTTON_CLASS =
  "px-5 py-2.5 text-sm font-medium text-white bg-brand-primary hover:bg-blue-600 rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50";
const CANCEL_BUTTON_CLASS =
  "px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors disabled:opacity-50";
const FOOTER_CLASS = "flex items-center justify-end gap-3 mt-2";

function telegramErrorKey(code: TelegramErrorCode): TelegramErrorKey {
  switch (code) {
    case "invalid_phone":
      return "telegram.errors.invalid_phone";
    case "invalid_code":
      return "telegram.errors.invalid_code";
    case "code_expired":
      return "telegram.errors.code_expired";
    case "password_invalid":
      return "telegram.errors.password_invalid";
    case "flood_wait":
      return "telegram.errors.flood_wait";
    case "network":
      return "telegram.errors.network";
    case "sign_up_required":
      return "telegram.errors.sign_up_required";
    case "restart_required":
      return "telegram.errors.restart_required";
    case "server_error":
      return "telegram.errors.server_error";
    case "not_configured":
      return "telegram.errors.not_configured";
    case "io_error":
      return "telegram.errors.io_error";
    default:
      return "telegram.errors.generic";
  }
}

function countdownSeconds(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

function sanitizeCountryCode(value: string): string {
  const cleaned = value.replace(/[^\d+]/g, "");
  return cleaned.startsWith("+")
    ? `+${cleaned.slice(1).replace(/\+/g, "")}`
    : cleaned.replace(/\+/g, "");
}

// Calling code -> ISO alpha-2, from country-telephone-data (which carries the
// NANP area-code entries such as +1242 Bahamas). Lower priority wins (+1 -> US
// over CA); a format-bearing entry beats format-less shared-code territories
// (+44 -> GB, +61 -> AU); remaining ties keep the later entry.
const DIAL_CODE_COUNTRIES: ReadonlyMap<string, string> = (() => {
  const best = new Map<
    string,
    { iso2: string; priority: number; hasFormat: boolean }
  >();
  for (const country of allCountries) {
    const candidate = {
      iso2: country.iso2.toUpperCase(),
      priority: country.priority,
      hasFormat: Boolean(country.format),
    };
    const current = best.get(country.dialCode);
    const better =
      current === undefined ||
      candidate.priority < current.priority ||
      (candidate.priority === current.priority &&
        (candidate.hasFormat || !current.hasFormat));
    if (better) best.set(country.dialCode, candidate);
  }
  return new Map(
    Array.from(best, ([dialCode, entry]) => [dialCode, entry.iso2] as const),
  );
})();

const DIAL_CODES_LONGEST_FIRST: readonly string[] = Array.from(
  DIAL_CODE_COUNTRIES.keys(),
).sort((a, b) => b.length - a.length);

function resolveCountryIso2(countryCode: string): string | null {
  if (!countryCode.startsWith("+")) return null;
  const digits = countryCode.slice(1);
  if (digits.length === 0) return null;
  for (const dialCode of DIAL_CODES_LONGEST_FIRST) {
    if (digits.startsWith(dialCode)) {
      return DIAL_CODE_COUNTRIES.get(dialCode) ?? null;
    }
  }
  return null;
}

export function TelegramLoginDialog({
  open,
  onClose,
  onConnected,
}: TelegramLoginDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const countryId = useId();
  const phoneId = useId();
  const codeId = useId();
  const passwordId = useId();

  const [step, setStep] = useState<Step>("phone");
  const [countryCode, setCountryCode] = useState(DEFAULT_COUNTRY_CODE);
  const [phoneInput, setPhoneInput] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [passwordHint, setPasswordHint] = useState<string | null>(null);
  const [codeMeta, setCodeMeta] = useState<TelegramCodeRequestResult | null>(
    null,
  );
  const [flowId, setFlowId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TelegramCommandError | null>(null);
  const [resendIn, setResendIn] = useState(0);
  const [floodIn, setFloodIn] = useState(0);

  // Bumped on close/unmount so late async results are ignored.
  const opRef = useRef(0);
  const flowIdRef = useRef<string | null>(null);

  const resetState = useCallback(() => {
    setStep("phone");
    setCountryCode(DEFAULT_COUNTRY_CODE);
    setPhoneInput("");
    setCode("");
    setPassword("");
    setPasswordHint(null);
    setCodeMeta(null);
    setFlowId(null);
    flowIdRef.current = null;
    setBusy(false);
    setError(null);
    setResendIn(0);
    setFloodIn(0);
  }, []);

  const cancelActiveFlow = useCallback(() => {
    const activeFlowId = flowIdRef.current;
    flowIdRef.current = null;
    if (activeFlowId) {
      void cancelTelegramLogin(activeFlowId).catch(() => {
        // Best-effort cancel: abandoning the flow must not surface an error.
      });
    }
  }, []);

  const handleClose = useCallback(() => {
    opRef.current += 1;
    cancelActiveFlow();
    resetState();
    onClose();
  }, [cancelActiveFlow, onClose, resetState]);

  // Unmounting mid-flow (e.g. parent closes the login overlay) still cancels.
  useEffect(() => {
    return () => {
      opRef.current += 1;
      cancelActiveFlow();
    };
  }, [cancelActiveFlow]);

  // One chained timeout tick decrements both the resend and flood countdowns.
  useEffect(() => {
    if (!open || (resendIn <= 0 && floodIn <= 0)) return;
    const timer = window.setTimeout(() => {
      if (resendIn > 0) setResendIn(resendIn - 1);
      if (floodIn > 0) {
        const next = floodIn - 1;
        setFloodIn(next);
        if (next === 0) {
          setError((current) =>
            current?.code === "flood_wait" ? null : current,
          );
        }
      }
    }, 1000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [open, resendIn, floodIn]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, handleClose]);

  if (!open) return null;

  const beginOp = () => {
    const op = ++opRef.current;
    setBusy(true);
    setError(null);
    return op;
  };

  const isActive = (op: number) => opRef.current === op;

  const applyError = (err: unknown) => {
    const normalized = normalizeTelegramError(err);
    setError(normalized);
    if (normalized.code === "flood_wait") {
      setFloodIn(countdownSeconds(normalized.retryAfterSecs));
    }
    if (normalized.code === "code_expired") {
      setResendIn(0);
    }
    if (normalized.code === "restart_required") {
      flowIdRef.current = null;
      setFlowId(null);
      setCodeMeta(null);
      setStep("phone");
      setCode("");
      setPassword("");
      setPasswordHint(null);
      setResendIn(0);
    }
    if (normalized.code === "password_invalid" && normalized.hint) {
      setPasswordHint(normalized.hint);
    }
  };

  const applyCodeRequestResult = (result: TelegramCodeRequestResult) => {
    flowIdRef.current = result.flowId;
    setFlowId(result.flowId);
    setCodeMeta(result);
    setCode("");
    setResendIn(countdownSeconds(result.timeoutSecs));
  };

  const completeLogin = (profile: TelegramProfile) => {
    opRef.current += 1;
    flowIdRef.current = null;
    resetState();
    onConnected(profile);
    onClose();
  };

  const handleRequestCode = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || floodIn > 0) return;
    const phone = buildTelegramPhone(countryCode, phoneInput);
    if (!phone) return;
    if (!PHONE_PATTERN.test(phone)) {
      setError(new TelegramCommandError("invalid_phone"));
      return;
    }
    const op = beginOp();
    setFloodIn(0);
    try {
      const result = await requestTelegramCode(phone);
      if (!isActive(op)) return;
      applyCodeRequestResult(result);
      setStep("code");
      setBusy(false);
    } catch (err) {
      if (!isActive(op)) return;
      setBusy(false);
      applyError(err);
    }
  };

  const handleVerifyCode = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || floodIn > 0 || !flowId) return;
    const trimmed = code.trim();
    if (!trimmed) return;
    const op = beginOp();
    try {
      const result = await signInTelegram(flowId, trimmed);
      if (!isActive(op)) return;
      setBusy(false);
      if (result.status === "connected") {
        completeLogin(result.profile);
        return;
      }
      setPasswordHint(result.hint);
      setPassword("");
      setCode("");
      setResendIn(0);
      setStep("password");
    } catch (err) {
      if (!isActive(op)) return;
      setBusy(false);
      applyError(err);
    }
  };

  const handleCheckPassword = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || floodIn > 0 || !flowId || password.length === 0) return;
    const op = beginOp();
    try {
      const result = await checkTelegramPassword(flowId, password);
      if (!isActive(op)) return;
      setBusy(false);
      if (result.status === "connected") {
        completeLogin(result.profile);
        return;
      }
      setPasswordHint(result.hint);
      setPassword("");
      setError(
        new TelegramCommandError("password_invalid", { hint: result.hint }),
      );
    } catch (err) {
      if (!isActive(op)) return;
      setBusy(false);
      const normalized = normalizeTelegramError(err);
      if (normalized.code === "password_invalid") setPassword("");
      applyError(normalized);
    }
  };

  const handleResendCode = async () => {
    if (busy || resendIn > 0 || floodIn > 0 || !flowId) return;
    const op = beginOp();
    try {
      const result = await resendTelegramCode(flowId);
      if (!isActive(op)) return;
      applyCodeRequestResult(result);
      setBusy(false);
    } catch (err) {
      if (!isActive(op)) return;
      setBusy(false);
      applyError(err);
    }
  };

  let errorMessage: string | null = null;
  if (error) {
    errorMessage =
      error.code === "flood_wait"
        ? t("telegram.errors.flood_wait", { seconds: floodIn })
        : t(telegramErrorKey(error.code));
  }

  let sentMessage: string | null = null;
  if (codeMeta) {
    switch (codeMeta.codeType) {
      case "app":
        sentMessage = t("telegram.code_sent.app");
        break;
      case "sms":
        sentMessage = t("telegram.code_sent.sms");
        break;
      case "call":
        sentMessage = t("telegram.code_sent.call");
        break;
      case "email":
        sentMessage = codeMeta.emailPattern
          ? t("telegram.code_sent.email_pattern", {
              pattern: codeMeta.emailPattern,
            })
          : t("telegram.code_sent.email");
        break;
      case "unknown":
        sentMessage = t("telegram.code_sent.unknown");
        break;
    }
  }

  const codeLength =
    codeMeta?.codeLength !== null &&
    codeMeta?.codeLength !== undefined &&
    codeMeta.codeLength > 0
      ? codeMeta.codeLength
      : null;

  const countryIso2 = resolveCountryIso2(countryCode);

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm px-4"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id={titleId}
              className="text-lg font-bold text-gray-900 dark:text-white"
            >
              {step === "password"
                ? t("telegram.two_factor_title")
                : t("telegram.title")}
            </h2>
            {step === "phone" && (
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("telegram.subtitle")}
              </p>
            )}
            {step === "password" && (
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("telegram.two_factor_subtitle")}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t("common.close")}
            className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {step === "phone" && (
          <form
            autoComplete="off"
            onSubmit={(event) => {
              void handleRequestCode(event);
            }}
            className="flex flex-col gap-4"
          >
            <div className="flex gap-3">
              <div className="w-24 shrink-0">
                <label htmlFor={countryId} className={LABEL_CLASS}>
                  {t("telegram.country_code_label")}
                </label>
                <div className="relative flex">
                  <input
                    id={countryId}
                    type="tel"
                    inputMode="tel"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={countryCode}
                    onChange={(event) => {
                      setCountryCode(sanitizeCountryCode(event.target.value));
                    }}
                    className={`${INPUT_CLASS} pr-11`}
                  />
                  <div
                    aria-hidden="true"
                    data-testid="telegram-country-flag"
                    data-country={countryIso2 ?? undefined}
                    className="pointer-events-none absolute right-4 top-1/2 flex h-[15px] w-5 -translate-y-1/2 items-center justify-center"
                  >
                    {countryIso2 ? (
                      <span
                        data-testid="telegram-country-flag-image"
                        className={`fi-${countryIso2.toLowerCase()} block h-full w-full rounded-[2px] bg-contain bg-center bg-no-repeat`}
                      />
                    ) : (
                      <Globe
                        aria-hidden="true"
                        data-testid="telegram-country-flag-fallback"
                        className="h-4 w-4 text-gray-400 dark:text-gray-500"
                      />
                    )}
                  </div>
                </div>
              </div>
              <div className="flex-1 min-w-0">
                <label htmlFor={phoneId} className={LABEL_CLASS}>
                  {t("telegram.phone_label")}
                </label>
                <input
                  id={phoneId}
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={phoneInput}
                  onChange={(event) => {
                    setPhoneInput(digitsOnly(event.target.value));
                  }}
                  placeholder={t("telegram.phone_placeholder")}
                  className={INPUT_CLASS}
                />
              </div>
            </div>

            {errorMessage && (
              <p
                role="alert"
                aria-live="assertive"
                className="text-sm text-red-500"
              >
                {errorMessage}
              </p>
            )}

            <div className={FOOTER_CLASS}>
              <button
                type="button"
                onClick={handleClose}
                className={CANCEL_BUTTON_CLASS}
              >
                {t("telegram.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || floodIn > 0 || phoneInput.trim().length === 0}
                className={PRIMARY_BUTTON_CLASS}
              >
                {busy && <LoaderCircle className="w-4 h-4 animate-spin" />}
                {t("telegram.send_code")}
              </button>
            </div>
          </form>
        )}

        {step === "code" && (
          <form
            autoComplete="off"
            onSubmit={(event) => {
              void handleVerifyCode(event);
            }}
            className="flex flex-col gap-4"
          >
            {sentMessage && (
              <p className="text-sm text-gray-700 dark:text-gray-300">
                {sentMessage}
              </p>
            )}
            {codeLength !== null && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("telegram.code_length_hint", { length: codeLength })}
              </p>
            )}

            <div>
              <label htmlFor={codeId} className={LABEL_CLASS}>
                {t("telegram.code_label")}
              </label>
              <input
                id={codeId}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={codeLength ?? undefined}
                value={code}
                onChange={(event) => {
                  const digits = digitsOnly(event.target.value);
                  setCode(
                    codeLength !== null ? digits.slice(0, codeLength) : digits,
                  );
                }}
                placeholder={t("telegram.code_placeholder")}
                className={INPUT_CLASS}
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                aria-live="assertive"
                className="text-sm text-red-500"
              >
                {errorMessage}
              </p>
            )}

            <div className={FOOTER_CLASS}>
              <button
                type="button"
                onClick={() => {
                  void handleResendCode();
                }}
                disabled={busy || resendIn > 0 || floodIn > 0}
                className="mr-auto px-2 py-2 text-sm font-medium text-brand-text hover:underline disabled:opacity-60 disabled:cursor-not-allowed disabled:no-underline transition-colors"
              >
                {resendIn > 0
                  ? t("telegram.resend_in", { seconds: resendIn })
                  : t("telegram.resend")}
              </button>
              <button
                type="button"
                onClick={handleClose}
                className={CANCEL_BUTTON_CLASS}
              >
                {t("telegram.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || floodIn > 0 || code.trim().length === 0}
                className={PRIMARY_BUTTON_CLASS}
              >
                {busy && <LoaderCircle className="w-4 h-4 animate-spin" />}
                {t("telegram.verify")}
              </button>
            </div>
          </form>
        )}

        {step === "password" && (
          <form
            onSubmit={(event) => {
              void handleCheckPassword(event);
            }}
            className="flex flex-col gap-4"
          >
            {passwordHint && (
              <div className="rounded-lg bg-gray-50 dark:bg-[#2a2b2f] px-3 py-2 text-sm">
                <p className="font-medium text-gray-700 dark:text-gray-300">
                  {t("telegram.hint_label")}
                </p>
                <p className="text-gray-900 dark:text-white break-words">
                  {passwordHint}
                </p>
              </div>
            )}

            <div>
              <label htmlFor={passwordId} className={LABEL_CLASS}>
                {t("telegram.password_label")}
              </label>
              <input
                id={passwordId}
                type="password"
                autoComplete="current-password"
                spellCheck={false}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
                className={INPUT_CLASS}
              />
            </div>

            {errorMessage && (
              <p
                role="alert"
                aria-live="assertive"
                className="text-sm text-red-500"
              >
                {errorMessage}
              </p>
            )}

            <div className={FOOTER_CLASS}>
              <button
                type="button"
                onClick={handleClose}
                className={CANCEL_BUTTON_CLASS}
              >
                {t("telegram.cancel")}
              </button>
              <button
                type="submit"
                disabled={busy || floodIn > 0 || password.length === 0}
                className={PRIMARY_BUTTON_CLASS}
              >
                {busy && <LoaderCircle className="w-4 h-4 animate-spin" />}
                {t("telegram.verify")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
