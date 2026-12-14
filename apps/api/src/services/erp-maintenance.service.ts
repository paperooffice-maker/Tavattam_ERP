import { ApiError } from "../lib/http";
import { measurePerformancePhase, type RequestPerformance, unwrapInstrumentedDatabase } from "../lib/performance-instrumentation";

// Keep the drain recoverable if a Worker terminates before its finally block.
// Thirty minutes also exceeds the maximum scheduled Worker invocation duration.
const workspaceRequestLeaseMs = 30 * 60_000;
const workspaceRequestRenewalMs = 5 * 60_000;
const workspaceSchemaCacheMs = 30_000;
const workspaceExpiryCleanupMs = 60_000;

type WorkspaceSchema = {
  hasRestoreJobs: boolean;
  hasResetJobs: boolean;
  hasPlanChangeJobs: boolean;
  hasExpiry: boolean;
};

type SchemaCacheEntry = {
  expiresAt: number;
  value: Promise<WorkspaceSchema>;
};

// The recovery tables are installation-local and can only be added by a
// migration. Cache a positive capability result briefly so normal requests do
// not repeatedly scan sqlite_schema, while still discovering newly-applied
// recovery migrations quickly. Negative results are never cached.
const workspaceSchemaCache = new WeakMap<object, SchemaCacheEntry>();
const workspaceExpiryCleanupAt = new WeakMap<object, number>();

function scheduleExpiredWorkspaceLeaseCleanup(db: D1Database) {
  const key = unwrapInstrumentedDatabase(db) as unknown as object;
  const now = Date.now();
  const lastCleanupAt = workspaceExpiryCleanupAt.get(key) ?? 0;
  if (now - lastCleanupAt < workspaceExpiryCleanupMs) return;
  workspaceExpiryCleanupAt.set(key, now);
  // Cleanup is deliberately detached from admission and release. It is
  // bounded per Worker/DB instance and never removes active or NULL-expiry
  // leases; reset/restore/plan-change paths retain their synchronous cleanup.
  setTimeout(() => {
    void db.prepare("DELETE FROM erp_restore_requests WHERE expires_at<=?").bind(Date.now()).run()
      .catch(() => workspaceExpiryCleanupAt.delete(key));
  }, 0);
}

async function readWorkspaceSchema(db: D1Database): Promise<WorkspaceSchema> {
  const key = unwrapInstrumentedDatabase(db) as unknown as object;
  const cached = workspaceSchemaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const value = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
    AND name IN ('erp_restore_jobs','erp_reset_jobs','erp_plan_change_jobs')
    UNION ALL SELECT 'expiring_requests' FROM pragma_table_info('erp_restore_requests')
      WHERE name='expires_at'`).all<{ name: string }>()
    .then((schema) => {
      const tables = new Set(schema.results.map(({ name }) => name));
      return {
        hasRestoreJobs: tables.has("erp_restore_jobs"),
        hasResetJobs: tables.has("erp_reset_jobs"),
        hasPlanChangeJobs: tables.has("erp_plan_change_jobs"),
        hasExpiry: tables.has("expiring_requests"),
      } satisfies WorkspaceSchema;
    });

  const entry: SchemaCacheEntry = { expiresAt: Date.now() + workspaceSchemaCacheMs, value };
  workspaceSchemaCache.set(key, entry);
  void value.then((schema) => {
    // Do not cache partial migration states. This ensures a newly-added
    // expiry, reset, or plan-change gate is observed immediately while an
    // installation is progressing through its recovery migrations.
    if (!(schema.hasRestoreJobs && schema.hasExpiry && schema.hasResetJobs && schema.hasPlanChangeJobs)) {
      workspaceSchemaCache.delete(key);
    }
  }).catch(() => {
    workspaceSchemaCache.delete(key);
  });
  return value;
}

export async function hasRestoreSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='erp_restore_jobs'").first());
}

export async function hasResetSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='erp_reset_jobs'").first());
}

export async function hasPlanChangeSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='erp_plan_change_jobs'").first());
}

export async function inWorkspaceRequest<T>(db: D1Database, work: () => Promise<T>, expiresAt?: number, performanceState?: RequestPerformance): Promise<T> {
  const admission = async () => {
    const schema = await readWorkspaceSchema(db);
    if (!schema.hasRestoreJobs) return undefined;
    const id = crypto.randomUUID();
    const resetGate = schema.hasResetJobs ? "AND NOT EXISTS (SELECT 1 FROM erp_reset_jobs WHERE phase NOT IN ('COMPLETE','FAILED'))" : "";
    const planGate = schema.hasPlanChangeJobs
      ? "AND NOT EXISTS (SELECT 1 FROM erp_plan_change_jobs WHERE phase='DRAINING' AND expires_at>unixepoch()*1000)" : "";
    const hasExpiry = schema.hasExpiry;
    if (hasExpiry) scheduleExpiredWorkspaceLeaseCleanup(db);
    const claim = hasExpiry ? "INSERT INTO erp_restore_requests(id,expires_at) SELECT ?,?" :
      "INSERT INTO erp_restore_requests(id) SELECT ?";
    const { meta } = await db.prepare(`${claim} WHERE NOT EXISTS (
      SELECT 1 FROM erp_restore_jobs WHERE phase NOT IN ('COMPLETE','FAILED')) ${resetGate} ${planGate}`)
      .bind(id, ...(hasExpiry ? [expiresAt ?? Date.now() + workspaceRequestLeaseMs] : [])).run();
    return { id, hasExpiry, meta };
  };
  const admissionResult = await measurePerformancePhase(performanceState, "workspace_lease_admission", admission);
  if (!admissionResult) return work();
  const { id, hasExpiry, meta } = admissionResult;
  if (!meta.changes) throw new ApiError(503, "WORKSPACE_MAINTENANCE", "The workspace is temporarily closed during a recovery or plan change.");
  // Connected HTTP requests can outlive the initial lease. Renew while the
  // invocation is active and never recreate a lease the drain already removed.
  const renewal = hasExpiry && expiresAt === undefined ? setInterval(() => {
    const now = Date.now();
    void db.prepare("UPDATE erp_restore_requests SET expires_at=? WHERE id=? AND expires_at>?")
      .bind(now + workspaceRequestLeaseMs, id, now).run().catch(() => {});
  }, workspaceRequestRenewalMs) : undefined;
  try {
    return await work();
  } finally {
    clearInterval(renewal);
    await measurePerformancePhase(performanceState, "workspace_lease_release", () => db.prepare("DELETE FROM erp_restore_requests WHERE id=?").bind(id).run());
  }
}
