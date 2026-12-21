import { vi } from "vitest";
import { fetchWithAuth } from "./apiClient";
const mockedFetch = vi.mocked(fetchWithAuth);

export function fetchCallAt(index: number): (typeof mockedFetch.mock.calls)[number] {
  const call = mockedFetch.mock.calls[index];
  if (call === undefined)
    throw new Error(`expected fetch call ${String(index)}`);
  return call;
}

export function makeResponse(status: number): Response {
  const ok = status >= 200 && status < 300;
  return {
    status,
    ok,
    headers: { get: () => null },
  } as unknown as Response;
}

export function makeJsonResponse(status: number, body: unknown): Response {
  const ok = status >= 200 && status < 300;
  return {
    status,
    ok,
    headers: { get: () => null },
    json: () => body,
  } as unknown as Response;
}

// Drive error response with a cloneable body, mirroring the real API: 403
// rate-limit detection reads the body via response.clone() so the original
// response stays usable.
// Shape is the REAL Google Drive error format — the reason lives inside
// error.errors[] (developers.google.com/workspace/drive/api/guides/handle-errors),
// not at error.reason. The shape change exercises driveApi.isRateLimitError
// through the shared isRateLimit403Response.
export function makeRateLimitResponse(status: number, reason: string): Response {
  const ok = status >= 200 && status < 300;
  const body = {
    error: {
      code: status,
      message: "Rate Limit Exceeded",
      errors: [{ reason }],
    },
  };
  const response = {
    status,
    ok,
    headers: { get: () => null },
    json: () => body,
    clone: () => response,
  } as unknown as Response;
  return response;
}

// Legacy shape used by some older clients: top-level error.reason. Still
// supported for backward compatibility (no regression on the old contract).
export function makeLegacyRateLimitResponse(status: number, reason: string): Response {
  const ok = status >= 200 && status < 300;
  const body = {
    error: { code: status, message: "Rate Limit Exceeded", reason },
  };
  const response = {
    status,
    ok,
    headers: { get: () => null },
    json: () => body,
    clone: () => response,
  } as unknown as Response;
  return response;
}

// AbortSignal.reason is `any`; normalize it to a real Error so the mock's
// Promise rejection reasons stay Error-typed (like the real abort flow).
export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("aborted", "AbortError");
}
