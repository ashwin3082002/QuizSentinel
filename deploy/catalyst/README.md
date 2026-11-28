# QuizSentinel — Zoho Catalyst Hosting Target (Zero Core Lock-In)

QuizSentinel treats Zoho Catalyst strictly as an optional managed hosting target with **zero proprietary SDK dependencies** in `apps/web`, `apps/api`, `packages/domain`, `packages/ports`, or `packages/contracts`.

## Mode A — Recommended Managed Parity

- **Frontend (`apps/web`):** Deploy `apps/web/dist/` to **Catalyst Slate** (with `/config.json` runtime discovery and Unified Custom Domain Mapping e.g. `app.yourdomain.tld` + `api.yourdomain.tld` so `__Host-qs_sid` cookies and `WKWebView` SEB sessions remain same-site).
- **Backend (`apps/api` & `apps/worker`):** Deploy via **Catalyst AppSail** (`node22` or `linux/amd64` Docker container) with `"catalyst_auth": false`. The API server listens on `process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT || 8080` within 10s.
- **Persistence & Realtime:** Connect AppSail to External Managed **PostgreSQL 16** (`FORCE ROW LEVEL SECURITY`), **Valkey 8** (or PG `UNLOGGED` TTL cache + `SKIP LOCKED` queue), and **S3/R2/Stratus**. Live invigilation automatically uses universal `ETag`/`304` HTTP Delta Sync (`QS_REALTIME_MODE=delta_sync`) within AppSail's 30s HTTP request window—no `@zcatalyst/datastreams` SDK required.

## Mode B — Catalyst-Native Adapter (Optional Stage II)

If running without external PostgreSQL, mount an isolated `packages/adapters/adapter-catalyst` implementing the standard `packages/ports` interfaces over Catalyst Data Store (16 entities), NoSQL (5 high-write entities), Cache (`<= 48h`), Stratus (`Authenticated`), and Job Scheduling.
