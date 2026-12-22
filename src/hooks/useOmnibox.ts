import { useEffect, useMemo, useState } from "react";
import { useAuthStore } from "../store/authStore";
import { useDriveStore } from "../store/driveStore";
import { useActiveAccountId } from "../utils/activeAccount";
import { captureError } from "../utils/errorLog";
import {
  classifyOmniboxInput,
  type OmniboxCandidate,
} from "../omnibox/classifyOmnibox";
import { buildDefaultOmniboxDeps } from "../omnibox/omniboxDefaultDeps";
import {
  resolveOmniboxCandidate,
  type OmniboxErrorCode,
  type OmniboxOutcome,
  type OmniboxTarget,
} from "../omnibox/resolveOmnibox";

const OMNIBOX_SOURCE = "useOmnibox";
const OMNIBOX_DEBOUNCE_MS = 150;

export interface OmniboxState {
  candidate: OmniboxCandidate;
  status: "idle" | "pending" | "resolved" | "error";
  target: OmniboxTarget | null;
  errorCode: OmniboxErrorCode | null;
  /** True only while a link/forced-id lookup is in flight (feeds the one spinner). */
  isPending: boolean;
  /** True when a go-to or error row must be rendered above the list. */
  hasRow: boolean;
}

interface StoredOutcome {
  key: string;
  outcome: OmniboxOutcome;
}

export function useOmnibox({
  query,
  token,
}: {
  query: string;
  token: string | null;
}): OmniboxState {
  const candidate = useMemo(() => classifyOmniboxInput(query), [query]);
  const key = query.trim();
  const isCandidate = candidate.type !== "search" && key !== "";

  const rootFolders = useDriveStore((state) => state.rootFolders);
  const accountId = useActiveAccountId();
  const googleConnected = useAuthStore((state) => state.googleConnected);
  const telegramConnected = useAuthStore((state) => state.telegramConnected);

  const [stored, setStored] = useState<StoredOutcome | null>(null);

  useEffect(() => {
    if (!isCandidate) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    timer = setTimeout(() => {
      timer = null;
      const deps = buildDefaultOmniboxDeps({
        token,
        rootFolders,
        accountId,
        googleConnected,
        telegramConnected,
      });
      void resolveOmniboxCandidate(candidate, deps, controller.signal)
        .then((outcome) => {
          if (controller.signal.aborted) return;
          setStored({ key, outcome });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (
            (err instanceof DOMException || err instanceof Error) &&
            (err.name === "AbortError" || err.name === "TimeoutError")
          ) {
            return;
          }
          void captureError({
            level: "warn",
            source: OMNIBOX_SOURCE,
            message: `omnibox-resolve-failed err=${err instanceof Error ? err.name : typeof err}`,
          });
          setStored({ key, outcome: { kind: "error", code: "network" } });
        });
    }, OMNIBOX_DEBOUNCE_MS);
    return () => {
      if (timer !== null) clearTimeout(timer);
      controller.abort();
    };
  }, [
    isCandidate,
    candidate,
    key,
    token,
    rootFolders,
    accountId,
    googleConnected,
    telegramConnected,
  ]);

  const storedOutcome =
    stored !== null && stored.key === key ? stored.outcome : null;

  if (!isCandidate) {
    return {
      candidate,
      status: "idle",
      target: null,
      errorCode: null,
      isPending: false,
      hasRow: false,
    };
  }

  if (storedOutcome === null) {
    const isPending = candidate.type !== "bare-id";
    return {
      candidate,
      status: "pending",
      target: null,
      errorCode: null,
      isPending,
      hasRow: false,
    };
  }

  if (storedOutcome.kind === "none") {
    return {
      candidate,
      status: "idle",
      target: null,
      errorCode: null,
      isPending: false,
      hasRow: false,
    };
  }

  if (storedOutcome.kind === "error") {
    return {
      candidate,
      status: "error",
      target: null,
      errorCode: storedOutcome.code,
      isPending: false,
      hasRow: true,
    };
  }

  return {
    candidate,
    status: "resolved",
    target: storedOutcome.target,
    errorCode: null,
    isPending: false,
    hasRow: true,
  };
}
