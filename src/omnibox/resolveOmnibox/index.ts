import { classifyOmniboxInput } from "../classifyOmnibox";
import { resolveDriveCandidate } from "./driveResolution";
import {
  driveErrorCode,
  isAbortLike,
  logResolveFailure,
  OmniboxResolveError,
  throwIfAborted,
} from "./errors";
import { resolveTelegramCandidate } from "./telegramResolution";
import type { OmniboxOutcome, OmniboxResolverDeps } from "./types";

export type {
  DriveItemLookup,
  OmniboxDriveFileTarget,
  OmniboxDriveFolderTarget,
  OmniboxDriveLookupOptions,
  OmniboxErrorCode,
  OmniboxOutcome,
  OmniboxResolverDeps,
  OmniboxTarget,
  OmniboxTelegramTarget,
} from "./types";
export { OmniboxResolveError } from "./errors";

export async function resolveOmniboxCandidate(
  candidate: ReturnType<typeof classifyOmniboxInput>,
  deps: OmniboxResolverDeps,
  signal?: AbortSignal,
): Promise<OmniboxOutcome> {
  throwIfAborted(signal);
  switch (candidate.type) {
    case "search":
      return { kind: "none" };
    case "unsupported-link":
      return { kind: "error", code: "unsupportedLink" };
    case "id": {
      if (!candidate.valid) return { kind: "error", code: "invalidId" };
      try {
        return await resolveDriveCandidate(
          { id: candidate.id, linkKind: "any" },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        const code =
          err instanceof OmniboxResolveError ? err.code : driveErrorCode(err);
        return { kind: "error", code };
      }
    }
    case "bare-id": {
      try {
        return await resolveDriveCandidate(
          { id: candidate.id, linkKind: "any" },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        return { kind: "none" };
      }
    }
    case "drive-link": {
      try {
        return await resolveDriveCandidate(
          {
            id: candidate.id,
            linkKind: candidate.linkKind,
            ...(candidate.resourceKey !== undefined
              ? { resourceKey: candidate.resourceKey }
              : {}),
          },
          deps,
          signal,
        );
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        const code =
          err instanceof OmniboxResolveError ? err.code : driveErrorCode(err);
        return { kind: "error", code };
      }
    }
    case "telegram-link": {
      try {
        return await resolveTelegramCandidate(candidate, deps, signal);
      } catch (err: unknown) {
        if (signal?.aborted === true || isAbortLike(err)) throw err;
        logResolveFailure("telegram-link", "unexpected");
        return { kind: "error", code: "network" };
      }
    }
  }
}

export async function resolveOmnibox(
  raw: string,
  deps: OmniboxResolverDeps,
  signal?: AbortSignal,
): Promise<OmniboxOutcome> {
  return resolveOmniboxCandidate(classifyOmniboxInput(raw), deps, signal);
}
