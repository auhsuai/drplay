# drplay sync Worker

Cloudflare Worker that stores the three sync documents in a **private** R2
bucket. The desktop app calls this Worker with the user's Google access token;
the Worker verifies the token, derives `users/<sha256(sub)>/` and is the only
party that ever touches R2 (no R2 key or API token ever reaches the app or this
repo).

## Routes

| Method | Path | Document |
| --- | --- | --- |
| `GET`/`PUT` | `/v1/settings` | `users/<hash>/settings-v1.json` |
| `GET`/`PUT` | `/v1/history?part=watch` (default) | `users/<hash>/history-watch-v1.json` |
| `GET`/`PUT` | `/v1/history?part=collections` | `users/<hash>/history-collections-v1.json` |
| `DELETE` | `/v1/all` | deletes the three documents of the caller only |

Everything else is `404`. Responses: `ETag` is quoted (`"<hex>"`); writes honour
`If-Match` and `If-None-Match: *` (`412` on precondition failure); bodies are
capped at 5 MB (`413`) and must be a JSON object with `v: 1`.

## Local checks

```powershell
# unit tests (no network, fake R2 + fake Google verifier)
npx.cmd vitest run --config sync-worker/vitest.config.ts

# typecheck (the Worker has its own tsconfig, no app dependencies)
npx.cmd tsc -p sync-worker/tsconfig.json --noEmit
```

## Deploy

See [`../docs/sync-worker-deploy.md`](../docs/sync-worker-deploy.md). Short
version, run from `sync-worker/`:

```powershell
npx.cmd wrangler@4 login
npx.cmd wrangler@4 deploy
```

`wrangler.toml` has no secrets; the R2 binding and the optional
`ALLOWED_ORIGINS` variable are the only configuration.
