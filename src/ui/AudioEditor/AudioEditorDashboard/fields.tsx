import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Check, FolderOpen, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import {
  FOLDER_ERROR_I18N_KEYS,
  folderErrorCode,
  formatFolderDisplay,
  formatFolderPathLine,
  parseFolderInput,
  truncateWithEllipsis,
  type FolderErrorCode,
  type FolderFieldMeta,
} from "../../../audioEditor/folderInput";
import { resolveFolderInput } from "../../../audioEditor/folderResolver";
import { INPUT_CLASS } from "./constants";

const FIELD_LABEL_CLASS = "text-sm font-medium mb-1.5 block";

export function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div>
      <label
        htmlFor={htmlFor}
        className={FIELD_LABEL_CLASS}
        style={{ color: colors.textSecondary }}
      >
        {label}
      </label>
      {children}
    </div>
  );
}

export function OptionField({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  return (
    <div>
      <span
        className={FIELD_LABEL_CLASS}
        style={{ color: colors.textSecondary }}
      >
        {label}
      </span>
      {children}
    </div>
  );
}

const FOLDER_VALIDATION_DEBOUNCE_MS = 500;
const INPUT_ERROR_BORDER = "#f87171";

type FolderFieldStatus = "idle" | "checking" | "valid" | "error";

export function FolderField({
  id,
  label,
  folderId,
  meta,
  token,
  onCommit,
}: {
  id: string;
  label: string;
  folderId: string;
  meta: FolderFieldMeta | null;
  token?: string | null | undefined;
  onCommit: (folderId: string, meta: FolderFieldMeta | null) => void;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const { t } = useTranslation();
  const safeMeta = meta ?? null;
  const initialRaw = safeMeta?.raw ?? folderId;
  const [rawInput, setRawInput] = useState(initialRaw);
  const [focused, setFocused] = useState(false);
  const [status, setStatus] = useState<FolderFieldStatus>(
    initialRaw.trim() ? "checking" : "idle",
  );
  const [errorCode, setErrorCode] = useState<FolderErrorCode | null>(null);
  const rawInputRef = useRef(initialRaw);
  const commitRef = useRef(onCommit);
  const validateSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastValidatedRef = useRef<string | null>(null);

  useEffect(() => {
    commitRef.current = onCommit;
  }, [onCommit]);

  const clearPendingTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const validate = useCallback(
    async (raw: string) => {
      if (!raw.trim()) return;
      lastValidatedRef.current = raw.trim();
      const seq = ++validateSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("checking");
      setErrorCode(null);
      try {
        const result = await resolveFolderInput(raw, token, controller.signal);
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        setStatus("valid");
        setErrorCode(null);
        commitRef.current(result.id, {
          kind: result.kind,
          raw,
          path: result.path,
        });
      } catch (err: unknown) {
        if (seq !== validateSeqRef.current || controller.signal.aborted) return;
        setStatus("error");
        setErrorCode(folderErrorCode(err));
      }
    },
    [token],
  );

  useEffect(() => {
    const initial = rawInputRef.current;
    if (initial.trim()) {
      void validate(initial);
    }
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      validateSeqRef.current += 1;
    };
  }, [validate]);

  const handleChange = (next: string) => {
    rawInputRef.current = next;
    setRawInput(next);
    clearPendingTimer();
    abortRef.current?.abort();
    abortRef.current = null;
    validateSeqRef.current += 1;
    lastValidatedRef.current = null;
    if (!next.trim()) {
      setStatus("idle");
      setErrorCode(null);
      commitRef.current("", null);
      return;
    }
    setStatus("checking");
    setErrorCode(null);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void validate(next);
    }, FOLDER_VALIDATION_DEBOUNCE_MS);
  };

  const handleBlur = () => {
    setFocused(false);
    clearPendingTimer();
    const current = rawInputRef.current;
    if (!current.trim()) return;
    if (lastValidatedRef.current !== current.trim() || status === "error") {
      void validate(current);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    clearPendingTimer();
    const current = rawInputRef.current;
    if (current.trim()) void validate(current);
  };

  const parsedInput = parseFolderInput(rawInput);
  const isPathInput = parsedInput.ok && parsedInput.kind === "path";
  const matchesMeta =
    safeMeta !== null && rawInput.trim() === safeMeta.raw.trim();
  const resolvedPath =
    !isPathInput && status === "valid" && matchesMeta
      ? formatFolderPathLine(safeMeta.path)
      : "";
  const inputValue = isPathInput
    ? focused
      ? rawInput
      : matchesMeta && status !== "error"
        ? formatFolderDisplay(safeMeta.path)
        : truncateWithEllipsis(rawInput)
    : rawInput;
  const errorText =
    status === "error" && errorCode !== null
      ? t(FOLDER_ERROR_I18N_KEYS[errorCode])
      : null;

  return (
    <div>
      <div
        data-testid={`${id}-label-row`}
        className="mb-1.5 flex items-center h-5 min-w-0"
      >
        <label
          htmlFor={id}
          className="text-sm font-medium shrink-0 whitespace-nowrap"
          style={{ color: colors.textSecondary }}
        >
          {label}
        </label>
        {errorText ? (
          <span
            id={`${id}-error`}
            data-testid={`${id}-error`}
            role="alert"
            title={errorText}
            className="ml-2 min-w-0 flex-1 truncate text-xs font-medium text-red-400"
          >
            {errorText}
          </span>
        ) : resolvedPath ? (
          <span className="min-w-0 flex-1 truncate">
            <span
              className="text-sm"
              style={{ color: colors.textSecondary, fontWeight: 500 }}
            >
              {": "}
            </span>
            <span
              id={`${id}-path`}
              data-testid={`${id}-path`}
              title={resolvedPath}
              className="text-sm font-semibold"
              style={{ color: colors.textPrimary }}
            >
              {resolvedPath}
            </span>
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <div className="relative flex-1 min-w-0">
          <FolderOpen
            className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: colors.textSecondary }}
            aria-hidden="true"
          />
          <input
            id={id}
            type="text"
            spellCheck={false}
            value={inputValue}
            onChange={(event) => {
              handleChange(event.target.value);
            }}
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
            aria-invalid={status === "error"}
            aria-describedby={status === "error" ? `${id}-error` : undefined}
            className={`${INPUT_CLASS} pl-10 pr-10 ${focused ? "" : "text-ellipsis"}`}
            style={{
              color: colors.textPrimary,
              borderColor:
                status === "error" ? INPUT_ERROR_BORDER : colors.border,
            }}
          />
          {status === "valid" ? (
            <Check
              data-testid={`${id}-valid`}
              className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-emerald-400"
              aria-hidden="true"
            />
          ) : null}
          {status === "error" ? (
            <X
              data-testid={`${id}-error-icon`}
              className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-red-400"
              aria-hidden="true"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
