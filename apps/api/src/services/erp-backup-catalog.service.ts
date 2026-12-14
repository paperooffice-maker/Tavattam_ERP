import { prepareSecurityAudit } from "../lib/security-audit";
import type { Env } from "../types";
import { advanceBackup, backupRecord } from "./erp-backup.service";

export type BackupAuditContext = { env: Env; req: { header(name: string): string | undefined } };
type BackupJob = Awaited<ReturnType<typeof advanceBackup>>;

export async function registerBackup(context: BackupAuditContext, job: BackupJob) {
  await context.env.DB.prepare(`INSERT INTO system_backups
    (id, operation_id, created_at, backup_size_bytes, table_counts, status, created_by)
    VALUES (?, ?, ?, 0, ?, 'IN_PROGRESS', ?) ON CONFLICT(id) DO NOTHING`).bind(job.id, job.id, job.createdAt,
      JSON.stringify({ type: job.type, schemaVersion: job.schemaVersion }), job.actorId).run();
}

export async function recordOutcome(context: BackupAuditContext, job: BackupJob, auditActor: string | null = job.actorId) {
  const verified = job.phase === "READY";
  const record = backupRecord(job);
  const audit = await prepareSecurityAudit(context, {
    actorId: auditActor, action: verified ? "ERP_BACKUP_VERIFIED" : "ERP_BACKUP_FAILED",
    targetType: "BACKUP", targetId: job.id, outcome: verified ? "SUCCESS" : "FAILURE",
    context: { type: job.type, schemaVersion: job.schemaVersion, reason: job.failureCode ?? null },
  }, `backup:${job.id}`);
  await context.env.DB.batch([
    context.env.DB.prepare(`INSERT INTO system_backups
      (id, operation_id, created_at, backup_size_bytes, r2_key, table_counts, status, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        backup_size_bytes=excluded.backup_size_bytes, r2_key=excluded.r2_key, table_counts=excluded.table_counts, status=excluded.status
      WHERE system_backups.status='IN_PROGRESS'`)
      .bind(job.id, job.id, job.createdAt, record.sizeBytes, job.manifest?.key ?? null,
        JSON.stringify({ tables: verified ? Object.fromEntries(job.tables.map(table => [table.name, table.rows])) : undefined,
          files: record.attachmentCount, recordCount: record.recordCount, type: record.type,
          schemaVersion: record.schemaVersion, verifiedAt: record.verifiedAt, reason: record.reason, manifestSha256: job.manifest?.sha256 ?? null }),
        record.status, job.actorId),
    audit,
  ]);
}

