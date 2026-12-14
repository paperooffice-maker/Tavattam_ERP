import { Hono, type Context } from "hono";
import { z } from "zod";
import { backupPageSize, backupTypes, restoreConfirmationText, type BackupIndex, type BackupRecord } from "@tavattam/shared";
import { verifyPassword } from "../lib/crypto";
import { ApiError, parseJson } from "../lib/http";
import { prepareSecurityAudit, writeSecurityAudit } from "../lib/security-audit";
import { requireRole } from "../middleware/auth";
import { advanceBackup, backupRecord, hasPrivateBackupStorage, readBackupProgress, startBackup } from "../services/erp-backup.service";
import { createBackupDownload, streamRecoveryTar } from "../services/erp-backup-archive.service";
import { recordOutcome, registerBackup } from "../services/erp-backup-catalog.service";
import { backupSettingsSchema, deleteBackup, hasBackupLifecycle, holdBackup, readBackupSettings, saveBackupSettings } from "../services/erp-backup-lifecycle.service";
import { activeReset } from "../services/erp-reset.service";
import { hasRestoreSchema } from "../services/erp-maintenance.service";
import { activeRestore, advanceRestore, cancelUnappliedRestore, restoreState, startRestore } from "../services/erp-restore.service";
import type { AppBindings } from "../types";

export const backupRoutes = new Hono<AppBindings>();
backupRoutes.use("*", requireRole("SUPER_ADMIN"), async (context, next) => {
  context.header("Cache-Control", "private, no-store");
  await next();
});

type CatalogRow = { id: string; created_at: string; backup_size_bytes: number; table_counts: string; status: BackupRecord["status"] };
const catalogColumns = "id, created_at, backup_size_bytes, table_counts, status";
const metadataSchema = z.object({
  type: z.enum(backupTypes).default("PRE_RESET"),
  tables: z.record(z.string(), z.number().int().nonnegative()).optional(),
  files: z.number().int().nonnegative().nullish(),
  recordCount: z.number().int().nonnegative().nullish(),
  schemaVersion: z.string().nullish(), verifiedAt: z.string().nullish(), reason: z.string().nullish(),
  manifestSha256: z.string().nullish(),
});

function fromCatalog(row: CatalogRow): BackupRecord {
  let metadata: z.infer<typeof metadataSchema> | undefined;
  try { metadata = metadataSchema.safeParse(JSON.parse(row.table_counts)).data; }
  catch { /* Keep older catalogue entries visible when metadata is unavailable. */ }
  return {
    id: row.id, type: metadata?.type ?? "PRE_RESET", createdAt: row.created_at, status: row.status,
    sizeBytes: row.backup_size_bytes, verifiedAt: metadata?.verifiedAt ?? null,
    recordCount: metadata?.recordCount ?? (metadata?.tables ? Object.values(metadata.tables).reduce((sum, n) => sum + n, 0) : null),
    attachmentCount: metadata?.files ?? null, schemaVersion: metadata?.schemaVersion ?? null, reason: metadata?.reason ?? null,
    portable: row.status === "VERIFIED" && Boolean(metadata?.manifestSha256),
  };
}

backupRoutes.get("/", async context => {
  const page = z.coerce.number().int().min(1).max(10000).safeParse(context.req.query("page") ?? 1);
  if (!page.success) throw new ApiError(422, "INVALID_BACKUP_PAGE", "Choose a valid backup history page.");
  const db = context.env.DB;
  const [catalog, summary] = await Promise.all([
    db.prepare(`SELECT ${catalogColumns} FROM system_backups WHERE status IN ('IN_PROGRESS', 'VERIFIED', 'FAILED', 'DELETING')
      ORDER BY datetime(created_at) DESC, id DESC LIMIT ? OFFSET ?`).bind(backupPageSize, (page.data - 1) * backupPageSize).all<CatalogRow>(),
    db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status='VERIFIED' THEN backup_size_bytes ELSE 0 END), 0) AS verifiedBytes,
      MAX(CASE WHEN status='VERIFIED' THEN COALESCE(
        CASE WHEN json_valid(table_counts) THEN json_extract(table_counts, '$.verifiedAt') END, created_at
      ) END) AS lastVerifiedAt
      FROM system_backups WHERE status IN ('IN_PROGRESS', 'VERIFIED', 'FAILED', 'DELETING')`)
      .first<Pick<BackupIndex, "total" | "verifiedBytes" | "lastVerifiedAt">>(),
  ]);
  return context.json({
    items: catalog.results.map(fromCatalog), ...summary!,
    privateStorageConfigured: hasPrivateBackupStorage(context.env),
    restoreConfigured: await hasRestoreSchema(db),
    lifecycleConfigured: await hasBackupLifecycle(db),
  } satisfies BackupIndex);
});

backupRoutes.get("/settings", async context => context.json(await readBackupSettings(context.env.DB)));

backupRoutes.put("/settings", async context => {
  const settings = await parseJson(context, backupSettingsSchema);
  await saveBackupSettings(context, settings, context.get("user").id);
  return context.json(settings);
});

backupRoutes.post("/:id/delete", async context => {
  const id = z.uuid().safeParse(context.req.param("id"));
  if (!id.success) throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup not found.");
  const deleted = await deleteBackup(context, id.data, context.get("user").id);
  return context.json({ deleted }, deleted ? 200 : 202);
});

backupRoutes.get("/restore/active", async context => {
  const job = await activeRestore(context.env.DB);
  return context.json({ restore: job && job.actor_id === context.get("user").id ? restoreState(job) : null });
});

backupRoutes.get("/:id/download", async context => {
  const id = context.req.param("id");
  const actorId = context.get("user").id;
  const audit = (action: string, ok: boolean) => writeSecurityAudit(context, {
    actorId, action: `ERP_BACKUP_DOWNLOAD_${action}`, targetType: "BACKUP", targetId: id, outcome: ok ? "SUCCESS" : "FAILURE",
  });
  let lease: Awaited<ReturnType<typeof holdBackup>>;
  try {
    lease = await holdBackup(context.env.DB, id, "download");
    const archive = await createBackupDownload(context.env, id);
    await audit("STARTED", true);
    const fileName = `erp-backup-${archive.manifest.createdAt.slice(0, 10)}-${archive.manifest.id}.tar`;
    let renewedAt = Date.now();
    return new Response(streamRecoveryTar(archive, async status => {
      try { await audit(status, status === "COMPLETE"); }
      finally { await lease?.release(); }
    }, async () => {
      if (!lease || Date.now() - renewedAt < 60_000) return;
      await lease.renew();
      renewedAt = Date.now();
    }), {
      headers: { "Content-Type": "application/x-tar", "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    await lease?.release();
    await audit("FAILED", false);
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "BACKUP_DOWNLOAD_FAILED", "The backup download could not start.");
  }
});

backupRoutes.get("/:id", async context => {
  const row = await context.env.DB.prepare(`SELECT ${catalogColumns} FROM system_backups WHERE id=?
    AND status IN ('IN_PROGRESS', 'VERIFIED', 'FAILED', 'DELETING')`).bind(context.req.param("id")).first<CatalogRow>();
  if (!row) throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup not found.");
  const record = fromCatalog(row);
  if (row.status === "DELETING") {
    record.reason = await context.env.DB.prepare("SELECT failure FROM erp_backup_lifecycle_deletions WHERE backup_id=?")
      .bind(row.id).first<string>("failure");
  }
  if (row.status === "IN_PROGRESS" && hasPrivateBackupStorage(context.env)) {
    const { job } = await readBackupProgress(context.env, row.id);
    return context.json({ ...backupRecord(job), status: "IN_PROGRESS" } satisfies BackupRecord);
  }
  return context.json(record);
});

backupRoutes.post("/", async context => {
  const { type } = await parseJson(context, z.strictObject({ type: z.enum(backupTypes).default("MANUAL") }));
  const actorId = context.get("user").id;
  try {
    const id = crypto.randomUUID();
    await writeSecurityAudit(context,{actorId,action:"ERP_BACKUP_REQUESTED",targetType:"BACKUP",targetId:id,context:{type}},`backup-requested:${id}`);
    const job = await startBackup(context.env, type, actorId, id);
    await registerBackup(context, job);
    const record = backupRecord(job);
    return context.json({ ...record, phase: record.progress?.phase }, 202);
  } catch (error) {
    await writeSecurityAudit(context, {
      actorId, action: "ERP_BACKUP_FAILED", targetType: "BACKUP", outcome: "FAILURE",
      context: { type, reason: error instanceof ApiError ? error.message : "Backup initialization failed." },
    });
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "BACKUP_START_FAILED", "Backup initialization failed.");
  }
});

function restoreHooks(context: Context<AppBindings>) {
  const actorId = context.get("user").id;
  return {
    async startPreBackup(id: string) {
      const env = context.env;
      if (await env.DB.prepare("SELECT 1 FROM system_backups WHERE id=?").bind(id).first()) return;
      const existing = await readBackupProgress(env, id).catch(error => {
        if (error instanceof ApiError && error.code === "BACKUP_NOT_FOUND") return null;
        throw error;
      });
      if (!existing) await registerBackup(context, await startBackup(env, "PRE_RESTORE", actorId, id));
      else await registerBackup(context, existing.job);
    },
    async advancePreBackup(id: string) {
      const job = await advanceBackup(context.env, id);
      if (job.phase === "READY" || job.phase === "FAILED") await recordOutcome(context, job);
      return backupRecord(job);
    },
    audit(action: string, id: string, outcome: "SUCCESS" | "FAILURE") {
      return prepareSecurityAudit(context, { actorId, action, targetType: "BACKUP_RESTORE", targetId: id, outcome },
        action === "ERP_RESTORE_INTERRUPTED" ? undefined : `restore:${id}:${action}`);
    },
  };
}

backupRoutes.post("/restore/start", async context => {
  if (await activeReset(context.env)) throw new ApiError(409, "RESET_IN_PROGRESS", "Finish the active workspace reset before starting restoration.");
  const { backupId, password } = await parseJson(context, z.strictObject({
    backupId: z.uuid(), password: z.string().min(1).max(128), confirmation: z.literal(restoreConfirmationText),
  }));
  const actorId = context.get("user").id;
  try {
    const hash = await context.env.DB.prepare("SELECT password_hash FROM users WHERE id=? AND role='SUPER_ADMIN' AND is_active=1")
      .bind(actorId).first<string>("password_hash");
    if (!hash || !await verifyPassword(password, hash)) {
      throw new ApiError(401, "INVALID_CREDENTIALS", "Enter your current password to restore a backup.");
    }
    const state = await startRestore(context.env, backupId, actorId, restoreHooks(context));
    return context.json(state, 202);
  } catch (error) {
    if (error instanceof ApiError && error.code === "RESET_IN_PROGRESS") throw error;
    await writeSecurityAudit(context, { actorId, action: "ERP_RESTORE_START_FAILED", targetType: "BACKUP", targetId: backupId, outcome: "FAILURE" });
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "RESTORE_START_FAILED", "The restore could not start.");
  }
});

backupRoutes.post("/restore/:id/advance", async context => {
  const id = z.uuid().safeParse(context.req.param("id"));
  if (!id.success) throw new ApiError(404, "RESTORE_NOT_FOUND", "Restore job not found.");
  try {
    return context.json(await advanceRestore(context.env, id.data, context.get("user").id, restoreHooks(context)));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    await writeSecurityAudit(context, {
      actorId: context.get("user").id, action: "ERP_RESTORE_INTERRUPTED", targetType: "BACKUP_RESTORE", targetId: id.data, outcome: "FAILURE",
    });
    throw new ApiError(503, "RESTORE_RETRY_REQUIRED", "The restore was interrupted. Resume the restore to continue.");
  }
});

backupRoutes.post("/restore/:id/cancel", async context => {
  const id = z.uuid().safeParse(context.req.param("id"));
  if (!id.success) throw new ApiError(404, "RESTORE_NOT_FOUND", "Restore job not found.");
  return context.json(await cancelUnappliedRestore(context.env, id.data, context.get("user").id, restoreHooks(context)));
});

backupRoutes.post("/:id/advance", async context => {
  const parsed = z.uuid().safeParse(context.req.param("id"));
  if (!parsed.success) throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup not found.");
  const lease = await holdBackup(context.env.DB, parsed.data, "advance");
  try {
    const job = await advanceBackup(context.env, parsed.data);
    if (job.phase === "READY" || job.phase === "FAILED") {
      await recordOutcome(context, job);
      return context.json({ ...backupRecord(job), ...(job.failureCode && { code: job.failureCode }) });
    }
    const record = backupRecord(job);
    return context.json({ ...record, phase: record.progress?.phase }, 202);
  } finally {
    await lease?.release();
  }
});
