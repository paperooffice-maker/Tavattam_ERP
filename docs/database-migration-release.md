# Database migration and release procedure

Wrangler D1 migrations are the deployed source of truth. The migration filenames and the target D1 `d1_migrations` ledger are historical records and must not be renamed or rewritten.

## Creating future migrations

1. Inspect the target D1 ledger before generating a migration.
2. Use `npm run db:generate` only from a clean, schema-reviewed branch.
3. Preserve every generated filename once it has been applied anywhere.
4. Review duplicate numeric prefixes explicitly; filename order is numeric, then lexical.
5. Run `npm run db:verify:migrations:isolated` and the affected application tests.
6. Run the release preflight against the intended environment.

The Drizzle journal is historical metadata for generation and is not a replacement for D1's applied ledger. It must not be regenerated wholesale. Any journal reconciliation requires a separate reviewed change that preserves all applied migration identities.

## Release order

`release-orchestrator.mjs` validates the branch-to-resource mapping, reads the D1 ledger, creates a private pre-migration D1/R2 backup when migrations are pending, applies only pending migrations, verifies the ledger and foreign-key integrity, deploys the API Worker, checks `/api/health`, deploys the frontend Worker, and checks the frontend URL.

Production execution requires both:

- `RELEASE_APPROVED=true`, supplied only by the protected production environment.
- `RELEASE_EXECUTION_APPROVED=true`, supplied by the release job after all checks pass.
- `RELEASE_AUTOMATION_ENABLED=true`, enabled only after the Cloudflare dashboard Git integration has been checked and any competing automatic Worker builds have been disabled or made non-deploying.

Direct calls to `deploy-cloudflare-build.mjs` are blocked unless the orchestrator has supplied `RELEASE_DATABASE_VERIFIED=true`.

## Backups and R2 recovery

The release backup uses Cloudflare's remote D1 export, stores the export, SHA-256 checksum and manifest in the environment-specific private backup bucket, and copies every referenced R2 attachment identified from the export into the release attachment prefix. The manifest records the source bucket, database identity, migration ledger preservation, attachment references and recovery instructions.

The backup command fails before migration if the D1 export, upload, attachment copy or verification fails. It never restores automatically and never overwrites production.

Development and production use different D1 IDs, document buckets and backup buckets.
