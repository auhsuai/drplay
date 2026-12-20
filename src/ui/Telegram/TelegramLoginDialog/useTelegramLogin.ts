import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { SubmitEvent } from "react";
import type { TFunction } from "i18next";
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
  type TelegramProfile,
} from "../../../utils/telegram";
import { DEFAULT_COUNTRY_CODE, PHONE_PATTERN } from "./constants";
import {
  countdownSeconds,
  resolveCodeLength,
  resolveCountryIso2,
  resolveErrorMessage,
  resolveSentMessage,
} from "./model";
import type { Step, TelegramLoginDialogProps } from "./types";

export function useTelegramLogin(
  { open, onClose, onConnected }: TelegramLoginDialogProps,
  t: TFunction,
) {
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

  const errorMessage = resolveErrorMessage(t, error, floodIn);

  const sentMessage = resolveSentMessage(t, codeMeta);

  const codeLength = resolveCodeLength(codeMeta);
  const countryIso2 = resolveCountryIso2(countryCode);

  return {
    titleId,
    countryId,
    phoneId,
    codeId,
    passwordId,
    step,
    countryCode,
    setCountryCode,
    phoneInput,
    setPhoneInput,
    code,
    setCode,
    password,
    setPassword,
    passwordHint,
    codeMeta,
    flowId,
    busy,
    error,
    resendIn,
    floodIn,
    handleClose,
    handleRequestCode,
    handleVerifyCode,
    handleCheckPassword,
    handleResendCode,
    errorMessage,
    sentMessage,
    codeLength,
    countryIso2,
  };
}
