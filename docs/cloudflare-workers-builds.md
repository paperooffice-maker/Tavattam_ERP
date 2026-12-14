# Cloudflare Workers Builds deployment contract

Workers Builds must use the repository root as the working directory.

Build command:

```text
npm run build:api && npm run build:web
```

Deploy command for the `dev` production branch on `tavattam-erp-api-dev`:

```text
npm run release:dev
```

Deploy command for the `main` production branch on `tavattam-erp-api`:

```text
npm run release:production
```

The release command deploys the API Worker first, verifies its health, then deploys the frontend Worker using the matching environment. It also retains the existing release authorization, backup, migration, maintenance-gate, schema, and smoke-test safeguards. It does not run another API or frontend build.

## Build environment

Set these non-secret variables separately on the `dev` and `main` Workers Builds configurations:

```text
WORKERS_CI_BRANCH=dev                 # dev configuration
WORKERS_CI_BRANCH=main                # main configuration
REQUIRE_GOOGLE_MAPS_API_KEY=false  # Maps remains optional until Google billing is enabled
```

Set the matching build-time secret:

```text
VITE_GOOGLE_MAPS_API_KEY=<Dev key>     # dev configuration
VITE_GOOGLE_MAPS_API_KEY=<Prod key>    # main configuration
```

The deploy command requires these variables/secrets in the corresponding Builds environment:

```text
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
RELEASE_AUTOMATION_ENABLED=true
RELEASE_EXECUTION_APPROVED=true
RELEASE_MAINTENANCE_CONFIRMED=true
RELEASE_CONTROL_SECRET=<environment-specific secret>
RELEASE_APPROVED=true                 # production only
```

For an existing production bootstrap only, the existing protected production bootstrap variables are also required: `PRODUCTION_BOOTSTRAP_APPROVED=true`, `SESSION_PEPPER_PROD`, `MOBILE_RELEASE_UPLOAD_SECRET_PROD`, `BOOTSTRAP_ADMIN_EMAIL_PROD`, `BOOTSTRAP_ADMIN_PASSWORD_PROD`, `RESEND_API_KEY_PROD`, `EMAIL_FROM_PROD`, and `GOOGLE_ROADS_API_KEY_PROD`. They are not needed for an already initialized environment unless the existing bootstrap path requires them.

The Cloudflare token must be scoped to the account and Workers/D1/R2 operations used by the release: Workers Scripts edit/deploy, D1 edit, R2 read/write, and Workers Builds configuration access where the dashboard requires it. Keep the token in the Builds secret store; never place it in the repository or frontend variables.

## GitHub fallback switch

The existing GitHub release workflow remains the fallback while native Builds are being verified. Automatic push-triggered GitHub validation/deployment is disabled only when the repository variable below is set to `true`:

```text
CLOUDFLARE_WORKERS_BUILDS_ENABLED=true
```

Manual `workflow_dispatch` remains available as the fallback. Set the variable only after a successful Dev Workers Build verification, then confirm that one push produces one native coordinated release before enabling the Production Worker configuration.

