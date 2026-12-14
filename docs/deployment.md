# G2C_Construction — Cloudflare Infrastructure & CI/CD

## 1. Infrastructure Architecture

`G2C_Construction` runs on **Cloudflare Workers** as a decoupled frontend + backend API architecture with strict environment isolation between **local development**, **testing (`dev`)**, and **production (`main`)**:

- **Frontend Worker (`apps/web`)**: React + Vite SPA served via Workers Static Assets (`ASSETS`) with `run_worker_first: true`. All `/api/*` requests are proxied to the matching backend API Worker over a **Cloudflare Service Binding (`API`)** — the frontend Worker has **no** direct D1 or R2 bindings.
- **Backend API Worker (`apps/api`)**: Hono API on Cloudflare Workers (`nodejs_compat`) with isolated D1 (`DB`), R2 (`DOCUMENTS`, `BACKUPS`), Images (`IMAGES`), and Durable Object (`MAINTENANCE_GATE`) bindings.
- **Single Authoritative Deployer**: GitHub Actions (`.github/workflows/release.yml`) is the sole deployment mechanism for both `dev` and `main`. Do **not** enable Cloudflare Workers Builds automatic Git deployments simultaneously, to avoid duplicate or out-of-order builds.

---

## 2. Workers, URLs, Databases & Storage Bindings

| Environment | Branch | Frontend Worker & URL | Backend API Worker & URL | D1 Database (`DB`) | R2 Storage (`DOCUMENTS` / `BACKUPS`) |
| --- | --- | --- | --- | --- | --- |
| **Local** | any | `g2c-construction-local` (`http://localhost:5173`) | `g2c-construction-api-local` (`http://127.0.0.1:8787`) | `g2c-construction-db-local` (local Wrangler state) | `g2c-construction-assets-local` / `g2c-construction-backups-local` |
| **Testing** | `dev` | `tavattam-erp-dev` (`https://tavattam-erp-dev.paperooffice.workers.dev`) | `tavattam-erp-api-dev` (`https://tavattam-erp-api-dev.paperooffice.workers.dev`) | `tavattam-erp-db-dev` (`32bd804e-2e62-42ea-ab28-6cbe4d701fea`) | `tavattam-erp-assets-dev` / `tavattam-erp-backups-dev` |
| **Production** | `main` | `tavattam-erp` (`https://tavattam-erp.paperooffice.workers.dev`) | `tavattam-erp-api` (`https://tavattam-erp-api.paperooffice.workers.dev`) | `tavattam-erp-db` (`7a181799-1495-4061-9b05-68be2a5a9b79`) | `tavattam-erp-assets` / `tavattam-erp-backups` |

---

## 3. Git Branch Workflow

- `dev` — Permanent testing/development branch. Pushing or merging to `dev` validates and, once the infrastructure readiness gate is enabled, deploys to the **testing** environment (`tavattam-erp-api-dev` + `tavattam-erp-dev` + `tavattam-erp-db-dev`).
- `main` — Permanent production branch. Production infrastructure is not provisioned; the Phase 2 readiness gate keeps production fail-closed.
- `feature/*` — Local/feature branches for development. Pull requests against `dev` or `main` run `.github/workflows/ci.yml` (lint, typecheck, unit/worker tests, builds, config verification, Wrangler dry-run, Playwright E2E) without deploying.
- **Never** automatically merge `dev` into `main`.

---

## 4. Automated Deployment Workflows

### Testing Deployment (`dev` -> `.github/workflows/release.yml`)
1. Detect new commit on `dev` (serialized via `concurrency: cloudflare-release-dev`).
2. `validate` job: `npm ci`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build:api`, `npm run build:web`, `npm run db:verify:migrations:isolated`, `npm run verify:deployment -- --environment dev --branch dev`, and `wrangler deploy --dry-run`.
3. `deploy_testing` job (`if: github.ref == 'refs/heads/dev'`, uses only `*_DEV` secrets): run preflight (`npm run release:preflight:dev`), drain `MAINTENANCE_GATE`, back up `tavattam-erp-db-dev` + `tavattam-erp-assets-dev` to `tavattam-erp-backups-dev` if migrations are pending, and apply pending D1 migrations.
4. Deploy `tavattam-erp-api-dev` and verify `GET /api/health` (`status: "ok"`, `database: "ok"`, `deployment: "testing"`).
5. Deploy `tavattam-erp-dev`.
6. `MAINTENANCE_GATE` remains in `MAINTENANCE` while `runSmokeTests("dev")` verifies frontend HTTP 200, frontend-to-API `/api/health` via service binding, environment identity, and CORS allow-origin & foreign-origin rejection.
7. Only after all mandatory checks pass does `release-orchestrator.mjs` reopen `MAINTENANCE_GATE`; `release.yml` then publishes status to `$GITHUB_STEP_SUMMARY`.

### Production Deployment (`main` -> `.github/workflows/release.yml`)
Runs `validate` followed by `deploy_production` (`if: github.ref == 'refs/heads/main'`, uses only `*_PROD` secrets) targeting `tavattam-erp-db`, `tavattam-erp-api`, `tavattam-erp`, `tavattam-erp-assets`, and `tavattam-erp-backups`.

- **Initial Production Bootstrap (Automatic, One-Time):** When `tavattam-erp-api` / `tavattam-erp` are missing and `tavattam-erp-db` is empty (or partially initialized with `d1_migrations`), `release-orchestrator.mjs` requires `PRODUCTION_BOOTSTRAP_APPROVED=true` and `SESSION_PEPPER_PROD` + `RELEASE_CONTROL_SECRET_PROD` in GitHub secrets. It refuses to run if non-empty user tables exist without `d1_migrations`, applies all migrations, verifies schema and foreign keys, deploys `tavattam-erp-api`, uploads production runtime secrets via `wrangler secret bulk` (never printed), activates `MAINTENANCE_GATE`, deploys `tavattam-erp`, runs full smoke tests, and only then opens `MAINTENANCE_GATE`. Once initialized, all subsequent deployments automatically use the normal controlled release path.

---

## 5. Local Development Setup

1. `npm install`
2. Copy `.env.example` to `apps/api/.dev.vars` and set strong local-only secrets (`BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `SESSION_PEPPER`, `RELEASE_CONTROL_SECRET`). Optionally copy `apps/web/.env.example` to `apps/web/.env.local` if using Google Maps locally.
3. Apply local D1 migrations: `npm run db:migrate:local`
4. Start frontend (`http://localhost:5173`) and local API (`http://127.0.0.1:8787`) using purely local D1/R2 state: `npm run dev` (or `npm run dev:local`). To explicitly connect local frontend/API dev to the remote Cloudflare testing (`dev`) D1/R2 resources instead, use `npm run dev:remote` (never connects to production).
5. Run checks: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`

Local secret files (`.env`, `.env.local`, `.dev.vars`, `.dev.vars.*`) are ignored via `.gitignore`.

---

## 6. Environment Variables & Secrets

Non-secret configuration is defined per environment in `apps/api/wrangler.jsonc` (`keep_vars: true` preserves runtime secrets across deploys).

### GitHub Repository Secrets (`Settings -> Secrets and variables -> Actions -> Repository secrets`)
Because `G2C_Construction` is a private repository on **GitHub Free**, branch protection rules and protected environment reviewer/wait-timer gates are not enforced by GitHub. Therefore, credentials are split into branch-scoped repository secrets and referenced strictly by branch-gated jobs (`deploy_testing` on `dev`, `deploy_production` on `main`):

- `CLOUDFLARE_API_TOKEN_DEV` — Testing Cloudflare API token (used only by `deploy_testing`).
- `CLOUDFLARE_API_TOKEN_PROD` — Production Cloudflare API token (used only by `deploy_production`).
- `CLOUDFLARE_ACCOUNT_ID` — Cloudflare Account ID (`86e8f3461770ae3ead1208da169dfec8`).
- `RELEASE_CONTROL_SECRET_DEV` — Testing maintenance gate secret (must match `g2c-construction-api-dev`).
- `RELEASE_CONTROL_SECRET_PROD` — Production maintenance gate secret (must match `tavattam-erp-api`).
- `RELEASE_AUTOMATION_ENABLED` — Set to `"true"` to enable automated deployments.
- `PRODUCTION_BOOTSTRAP_APPROVED` — Set to `"true"` to authorize the one-time initial production deployment when `main` is first merged (ignored once production is initialized; can be removed afterward).
- `SESSION_PEPPER_PROD` — Independent production HMAC/session pepper provisioned during initial production bootstrap (never reuse the testing pepper).
- `MOBILE_RELEASE_UPLOAD_SECRET_PROD` — Optional/mobile production APK staging secret provisioned during initial production bootstrap.
- `BOOTSTRAP_ADMIN_EMAIL_PROD` / `BOOTSTRAP_ADMIN_PASSWORD_PROD` / `RESEND_API_KEY_PROD` / `EMAIL_FROM_PROD` / `GOOGLE_ROADS_API_KEY_PROD` — Optional production runtime secrets provisioned during initial bootstrap if set.
- `VITE_GOOGLE_MAPS_API_KEY_DEV` / `VITE_GOOGLE_MAPS_API_KEY_PROD` — Browser Google Maps key (separate HTTP-referrer restrictions per environment).

**Security limitations of repository-level secrets (GitHub Free private repo):**
- Any collaborator with write access to the repository can push to `main` or modify workflow files (without GitHub-enforced branch protection or required reviewers).
- Repository-level secrets are not isolated by GitHub's environment approval plane; separation relies on `if: github.ref == 'refs/heads/dev'` vs `if: github.ref == 'refs/heads/main'` in `.github/workflows/release.yml`.
- Cloudflare Workers, D1, and R2 API token permissions are account-wide (`59e886148cd47e39851b7157b02627f6`), not per-resource; strict resource isolation is enforced by `apps/api/wrangler.jsonc`, `apps/web/wrangler.jsonc`, and `scripts/verify-deployment-config.mjs`.

### Cloudflare Dashboard Token Configuration
Create two custom API tokens in **Cloudflare Dashboard -> My Profile -> API Tokens -> Create Token -> Create Custom Token**:
1. **`g2c-construction-ci-dev`** -> store in GitHub Repository Secret `CLOUDFLARE_API_TOKEN_DEV`
2. **`g2c-construction-ci-prod`** -> store in GitHub Repository Secret `CLOUDFLARE_API_TOKEN_PROD`

Minimum permissions for each token:
- `Account` -> `Workers Scripts` -> `Edit`
- `Account` -> `D1` -> `Edit`
- `Account` -> `Workers R2 Storage` -> `Edit`
- `Account` -> `Account Settings` -> `Read`
- **Account Resources**: `Include` -> `Specific account` -> `Go2clients@gmail.com's Account` (`59e886148cd47e39851b7157b02627f6`)

### Cloudflare Worker Secrets (`npx wrangler secret put <NAME> --config apps/api/wrangler.jsonc --env dev|production`)
- `SESSION_PEPPER` — Independent HMAC/session pepper per environment (prevents cross-environment session token reuse).
- `RELEASE_CONTROL_SECRET` — Independent release maintenance gate token.
- `MOBILE_RELEASE_UPLOAD_SECRET` — Independent mobile APK staging secret.
- `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` — Optional initial bootstrap credentials (remove or leave unset after initial admin creation).
- `RESEND_API_KEY` / `EMAIL_FROM` — Optional email provider credentials (never configure production email credentials in testing).
- `GOOGLE_ROADS_API_KEY` — Optional server-side Google Roads key.

### Initial Production Secret Configuration (Before First `dev -> main` Merge)
Before merging `dev` into `main` for the first production release:
1. Ensure GitHub Repository Secrets include: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN_PROD`, `RELEASE_CONTROL_SECRET_PROD`, `SESSION_PEPPER_PROD`, `PRODUCTION_BOOTSTRAP_APPROVED` (`"true"`), and `RELEASE_AUTOMATION_ENABLED` (`"true"`), plus any optional `*_PROD` runtime secrets (`MOBILE_RELEASE_UPLOAD_SECRET_PROD`, `BOOTSTRAP_ADMIN_EMAIL_PROD`, `BOOTSTRAP_ADMIN_PASSWORD_PROD`, `RESEND_API_KEY_PROD`, `EMAIL_FROM_PROD`, `GOOGLE_ROADS_API_KEY_PROD`, `VITE_GOOGLE_MAPS_API_KEY_PROD`).
2. Merge `dev` into `main` and push. GitHub Actions automatically detects the uninitialized production state, initializes `tavattam-erp-db`, deploys `tavattam-erp-api`, attaches the production runtime secrets, deploys `tavattam-erp`, verifies smoke tests, and opens `MAINTENANCE_GATE`.
3. After the first production release succeeds, remove `PRODUCTION_BOOTSTRAP_APPROVED` (and `BOOTSTRAP_ADMIN_PASSWORD_PROD` if used) from GitHub Repository Secrets.

Never commit actual secret values to Git or print them in CI logs.

---

## 7. Database Migrations & Recovery

- Schema & migrations live in `packages/database/migrations/`.
- Generate a new migration: `npm run db:generate`
- Test locally: `npm run db:migrate:local` and `npm run db:verify:migrations:isolated`
- Manual remote migration (emergency only): `npm run db:migrate:dev` or `npm run db:migrate:prod`
- `scripts/create-release-backup.mjs` automatically exports D1 SQL + SHA-256 checksum + manifest + referenced R2 objects into `tavattam-erp-backups-dev` (or `tavattam-erp-backups`) **before** any pending remote migration is applied.

---

## 8. Rollback & Troubleshooting

- **Worker Rollback** (code-only, separate from database recovery):
  ```bash
  npx wrangler deployments list --config apps/api/wrangler.jsonc --env production
  npx wrangler rollback <VERSION_ID> --config apps/api/wrangler.jsonc --env production
  npx wrangler rollback <VERSION_ID> --config apps/web/wrangler.jsonc --env production
  ```
- **Database Recovery**: Never automatically reverse destructive migrations. Download `releases/<releaseId>/database.sql`, `database.sha256`, and `manifest.json` from `tavattam-erp-backups` (or `-dev`), verify the SHA-256 checksum, and restore into a disposable D1 target for validation before cutting over.
- **Maintenance Gate Stuck in `DRAINING`/`MAINTENANCE`**: Inspect, recover stale leases, or reopen via `POST /api/internal/maintenance` with `Authorization: Bearer <RELEASE_CONTROL_SECRET>` and `{"action":"status"}`, `{"action":"recover", ...}`, or `{"action":"open"}`. Operational `/api/*` routes remain protected in `MAINTENANCE` until smoke tests pass; `/api/health`, `/api/internal/maintenance`, recovery logins, and `/api/admin/reset-data` remain accessible.
- **Deployment Blocked by Safeguard**: Check `npm run verify:deployment -- --environment <dev|production> --branch <dev|main>` to confirm branch, Worker names, D1 IDs, R2 buckets, and `WEB_ORIGIN` match `scripts/deployment-targets.mjs`.
- **Testing Super Admin Password Reset**: Run `npm run admin:reset:dev` in an interactive terminal to securely reset the registered `SUPER_ADMIN` password (automatically selects the current registered `SUPER_ADMIN` email, or pass `--email <email>`) in `tavattam-erp-db-dev` via masked input, revoke active sessions, and verify authentication against `https://tavattam-erp-dev.paperooffice.workers.dev`. Production and previous-account databases are strictly blocked.
- **Production Super Admin Password Reset**: Run `npm run admin:reset:prod` in an interactive terminal to securely reset the registered production `SUPER_ADMIN` password in `tavattam-erp-db` (`7a181799-1495-4061-9b05-68be2a5a5a9b79`). Requires typing the explicit confirmation phrase `RESET PRODUCTION SUPER ADMIN` and entering/confirming the password via masked input, revokes active sessions, audits `PROD_ADMIN_PASSWORD_RECOVERY`, and verifies authentication against `https://tavattam-erp.paperooffice.workers.dev`. Testing and legacy databases are strictly blocked.
