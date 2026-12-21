import { describe, expect, it } from "vitest";
import { handleRequest } from "./index";
import {
  authRequest,
  makeEnv,
  SETTINGS_DOC,
  SETTINGS_KEY,
  setup,
  workerRequest,
} from "./testUtils";

describe("CORS", () => {
  it("echoes an allowlisted Origin with Vary: Origin on a normal response", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://tauri.localhost",
    );
    expect(response.headers.get("Vary")).toBe("Origin");
  });

  it("returns 200 for a GET and exposes the ETag header to cross-origin JS", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("returns 200 for a PUT and exposes the new ETag to cross-origin JS", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      authRequest("/v1/settings", {
        method: "PUT",
        headers: { Origin: "tauri://localhost" },
        body: '{"v":1,"theme":"light"}',
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).not.toBeNull();
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("exposes the ETag header on a 304 response", async () => {
    const { bucket, env, deps } = setup();
    const etag = bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: {
          Origin: "http://tauri.localhost",
          "If-None-Match": `"${etag}"`,
        },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(304);
    expect(response.headers.get("ETag")).toBe(`"${etag}"`);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("exposes the ETag header on JSON error responses too", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain(
      "ETag",
    );
  });

  it("does not expose ETag for an origin that is not allowlisted", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Access-Control-Expose-Headers")).toBeNull();
  });

  it("does not emit Access-Control-Allow-Origin for an unknown Origin", async () => {
    const { bucket, env, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);

    const response = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("uses ALLOWED_ORIGINS from the environment when provided", async () => {
    const { bucket, deps } = setup();
    bucket.seed(SETTINGS_KEY, SETTINGS_DOC);
    const env = makeEnv(bucket, "https://sync.example.app");

    const allowed = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "https://sync.example.app" },
      }),
      env,
      deps,
    );
    const denied = await handleRequest(
      authRequest("/v1/settings", {
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://sync.example.app",
    );
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("answers preflight OPTIONS with 204 and the allowed methods/headers without auth", async () => {
    const { bucket, env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/history", {
        method: "OPTIONS",
        headers: {
          Origin: "http://tauri.localhost",
          "Access-Control-Request-Method": "PUT",
        },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://tauri.localhost",
    );
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET,PUT,DELETE,OPTIONS",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).not.toBeNull();
    expect(response.headers.get("Access-Control-Max-Age")).toBe("600");
    expect(bucket.calls).toEqual([]);
  });

  // Same contract as the http.ts constants: this is what the browser compares
  // against the request headers, so each one is asserted by name.
  const NON_SAFELISTED_CLIENT_HEADERS = [
    "Authorization",
    "Content-Type",
    "If-Match",
    "If-None-Match",
    "Cache-Control",
  ] as const;

  it.each(NON_SAFELISTED_CLIENT_HEADERS)(
    "allows the non-safelisted client header %s on preflight",
    async (header) => {
      const { env, deps } = setup();

      const response = await handleRequest(
        workerRequest("/v1/settings", {
          method: "OPTIONS",
          headers: {
            Origin: "http://tauri.localhost",
            "Access-Control-Request-Method": "PUT",
          },
        }),
        env,
        deps,
      );

      const allowHeaders = response.headers.get("Access-Control-Allow-Headers");
      const allowed = (allowHeaders ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase());
      expect(
        allowed,
        `Access-Control-Allow-Headers is missing "${header}": the browser blocks the request at preflight`,
      ).toContain(header.toLowerCase());
    },
  );

  it("rejects a preflight from an unknown Origin with 403", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/settings", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 404 for a preflight on an unknown path", async () => {
    const { env, deps } = setup();

    const response = await handleRequest(
      workerRequest("/v1/unknown", {
        method: "OPTIONS",
        headers: { Origin: "http://tauri.localhost" },
      }),
      env,
      deps,
    );

    expect(response.status).toBe(404);
  });
});
