import { Globe, LoaderCircle } from "lucide-react";
import type { TFunction } from "i18next";
import {
  CANCEL_BUTTON_CLASS,
  FOOTER_CLASS,
  INPUT_CLASS,
  LABEL_CLASS,
  PRIMARY_BUTTON_CLASS,
} from "./constants";
import { digitsOnly, sanitizeCountryCode } from "./model";
import type { useTelegramLogin } from "./useTelegramLogin";

interface LoginFormStepsProps {
  t: TFunction;
  state: ReturnType<typeof useTelegramLogin>;
}

export function LoginFormSteps({
  t,
  state,
}: LoginFormStepsProps): React.JSX.Element {
  const {
    step,
    countryId,
    phoneId,
    codeId,
    passwordId,
    countryCode,
    setCountryCode,
    countryIso2,
    phoneInput,
    setPhoneInput,
    code,
    setCode,
    password,
    setPassword,
    passwordHint,
    busy,
    resendIn,
    floodIn,
    errorMessage,
    sentMessage,
    codeLength,
    handleClose,
    handleRequestCode,
    handleVerifyCode,
    handleCheckPassword,
    handleResendCode,
  } = state;

  return (
    <>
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
    </>
  );
}
