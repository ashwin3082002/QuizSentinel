# QuizSentinel

> A security-first, multi-tenant, platform-agnostic open-source quiz and assessment platform with Safe Exam Browser (SEB) integration.

**QuizSentinel** (`MPL-2.0`) is engineered around **open standards and Hexagonal Architecture (Ports & Adapters)**. Every business rule, exam timer, question version, RBAC guard, and SEB verification flow lives in vendor-neutral TypeScript packages — allowing you to write and test the entire platform locally first, then deploy effortlessly to **zero-cost free tiers** (Vercel, Cloudflare, Zoho Catalyst, Neon/Supabase, R2) or **self-host** via Docker Compose and HA servers without changing application code.

---

## Core Principles

- **100% Platform-Agnostic:** Zero cloud-vendor SDKs in frontend, core domain, REST APIs, or port interfaces. Infrastructure providers plug in strictly at startup via isolated adapters (`QS_PROVIDER_PROFILE`).
- **Write Code First, Provision Hosting Later:** Develop and verify the complete application locally using in-process PostgreSQL (`PGlite`) or Docker Compose (`PostgreSQL 16 + Valkey + SeaweedFS + Mailpit`) before choosing a hosting target.
- **Free-Tier Ready & Self-Hostable:** WinterCG web-standard Hono HTTP handlers and zero-daemon Postgres cache/queue fallbacks run cleanly on scale-to-zero serverless free tiers or on a single Docker host (`RPO <= 1h`).
- **Security-First (OWASP ASVS L2 / Selective L3):** Strict `org_id` tenant isolation (`TenantContext` + PostgreSQL `FORCE ROW LEVEL SECURITY`), Argon2id + OIDC PKCE + TOTP/WebAuthn MFA, AES-256-GCM envelope encryption for tenant secrets, and WebCrypto-encrypted offline exam drafts.
- **Honest Exam Integrity:** Dynamic `.seb` configuration (`sebs://`), dual Config Key + SEB JavaScript API (`updateKeys()`) validation, server-authoritative timers, hash-chained audit logs, and mandatory human-in-the-loop review (`AUTO_FAIL` is architecturally barred).
- **Calm, Accessible UX (WCAG 2.2 AA / AAA Prose):** Distraction-minimized **Exam Focus Mode** (`#FAF9F5` warm canvas, `44x44px` minimum targets, self-hosted `SIL OFL-1.1` fonts, zero external CDN requests, offline IndexedDB buffering).

---

## Architecture & Tech Stack

| Layer | Open-Source Stack | License |
|---|---|---|
| **Frontend (`apps/web`)** | React 19, TypeScript 5.x, Vite, TanStack Router & Query, Radix UI (`shadcn/ui`), Tailwind CSS v4, Lucide | `MIT` / `ISC` |
| **Backend (`apps/api`, `apps/worker`)** | Node.js 22 LTS, Hono (`@hono/zod-openapi` WinterCG HTTP), Zod, OpenAPI 3.1 + Scalar | `MIT` |
| **Data & State Ports** | PostgreSQL 16 (Drizzle ORM + `FORCE RLS`), Valkey 8 (or serverless Postgres/HTTP Redis), S3-compatible storage (SeaweedFS / R2 / S3) | `PostgreSQL` / `BSD-3` / `Apache-2.0` |
| **Auth & Security** | Portable Core Auth (`argon2` Argon2id, `arctic` OIDC PKCE, TOTP/WebAuthn), DOMPurify, Pino JSON + OpenTelemetry | `MIT` / `Apache-2.0` |
| **Quality & Testing** | pnpm + Turborepo, Biome, Vitest, Playwright + `@axe-core/playwright`, k6, Trivy, Syft CycloneDX SBOM | `MIT` / `Apache-2.0` |

### Hexagonal Monorepo Blueprint (Target Structure)

```text
QuizSentinel/
├── apps/
│   ├── web/                # Vendor-neutral React 19 SPA (static build)
│   ├── api/                # Portable Hono WinterCG HTTP API + WS/SSE / Delta Sync
│   └── worker/             # Optional continuous background worker (BullMQ / Postgres drain)
├── packages/
│   ├── contracts/          # Shared Zod schemas & OpenAPI 3.1 DTOs
│   ├── domain/             # Pure domain logic, SEB verifier, scoring, timers (zero SDKs)
│   ├── application/        # Use cases & TenantContext
│   ├── ports/              # Outbound Port interfaces (DB, Cache, Storage, Queue, Auth, Mail)
│   ├── ui/                 # Shared design tokens (--qs-*) & accessible components
│   └── adapters/           # Pluggable infra adapters (postgres, valkey, s3, smtp, catalyst, memory)
└── deploy/                 # Thin target manifests (docker-compose, ha, vercel, cloudflare, catalyst)
```

---

## License

Licensed under the **Mozilla Public License 2.0 (MPL-2.0)** — see [LICENSE](./LICENSE).
