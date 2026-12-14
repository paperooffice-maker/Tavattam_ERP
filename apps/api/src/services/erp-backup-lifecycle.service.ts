import { defaultBackupSettings, type BackupSettings } from "@tavattam/shared";
import { z } from "zod";
import { inWorkspaceRequest } from "./erp-maintenance.service";
import { ApiError } from "../lib/http";
import { prepareSecurityAudit } from "../lib/security-audit";
import type { Env } from "../types";
import { recordOutcome, registerBackup, type BackupAuditContext } from "./erp-backup-catalog.service";
import { advanceBackup, hasPrivateBackupStorage, privateBackupStorage, readBackupProgress, startBackup } from "./erp-backup.service";

export const backupCron = "*/5 * * * *";
const leaseMs = 30 * 60_000;
const catalogType = "json_extract(CASE WHEN json_valid(table_counts) THEN table_counts ELSE '{}' END, '$.type')";
const manifestDigest = "json_extract(CASE WHEN json_valid(table_counts) THEN table_counts ELSE '{}' END, '$.manifestSha256')";
const eligible = "status IN ('FAILED', 'VERIFIED')";
type StoredSettings = Omit<BackupSettings, "enabled"> & { enabled: number; actorId: string };
type Slot = { backup_id: string; actor_id: string; created_at: string };
type Deletion = { backup_id: string; actor_id: string | null; source: "MANUAL" | "RETENTION" };

export const backupSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  frequency: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter a valid backup time."),
  timeZone: z.string().trim().max(100).refine(value => {
    if (!/^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+/-]+)$/.test(value)) return false;
    try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
  }, "Enter an IANA timezone such as Asia/Kolkata."),
  retentionDays: z.union([z.literal(7), z.literal(30), z.literal(90)]),
});

export async function hasBackupLifecycle(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='erp_backup_lifecycle_settings' AND type='table'").first());
}

export async function requireBackupLifecycle(db: D1Database) {
  if (!await hasBackupLifecycle(db)) {
    throw new ApiError(503, "BACKUP_LIFECYCLE_MIGRATION_REQUIRED", "Backup scheduling and deletion require migration 0110.");
  }
}

async function configuredSettings(db: D1Database) {
  return db.prepare(`SELECT enabled,frequency,backup_time AS time,time_zone AS timeZone,
    retention_days AS retentionDays,actor_id AS actorId FROM erp_backup_lifecycle_settings WHERE id=1`).first<StoredSettings>();
}

export async function readBackupSettings(db: D1Database): Promise<BackupSettings> {
  await requireBackupLifecycle(db);
  const row = await configuredSettings(db);
  if (!row) return defaultBackupSettings;
  const { enabled, frequency, time, timeZone, retentionDays } = row;
  return { enabled: Boolean(enabled), frequency, time, timeZone, retentionDays };
}

export async function saveBackupSettings(context: BackupAuditContext, settings: BackupSettings, actorId: string) {
  const { DB: db } = context.env;
  await requireBackupLifecycle(db);
  if (settings.enabled) privateBackupStorage(context.env);
  const before = await readBackupSettings(db);
  await db.batch([
    db.prepare(`INSERT INTO erp_backup_lifecycle_settings VALUES (1,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,frequency=excluded.frequency,backup_time=excluded.backup_time,
      time_zone=excluded.time_zone,retention_days=excluded.retention_days,actor_id=excluded.actor_id`)
      .bind(Number(settings.enabled), settings.frequency, settings.time, settings.timeZone, settings.retentionDays, actorId),
    await prepareSecurityAudit(context, { actorId, action: "ERP_BACKUP_SETTINGS_UPDATED", targetType: "BACKUP_SETTINGS", context: { before, after: settings } }),
  ]);
}

export function scheduledBackupSlot(settings: Pick<BackupSettings, "frequency" | "time" | "timeZone">, now: Date) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: settings.timeZone, weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const { year, month, day, weekday, hour, minute } = Object.fromEntries(formatter.formatToParts(now).map(part => [part.type, part.value]));
  if (`${hour}:${minute}` < settings.time) return null;
  if (settings.frequency === "WEEKLY" && weekday !== "Mon") return null;
  if (settings.frequency === "MONTHLY" && day !== "01") return null;
  return `${year}-${month}-${day}`;
}

export async function holdBackup(db: D1Database, backupId: string, operation: "download" | "advance") {
  if (!await hasBackupLifecycle(db)) return undefined;
  const id = crypto.randomUUID();
  const result = await db.prepare(`INSERT INTO erp_backup_lifecycle_leases
    SELECT ?,id,? FROM system_backups WHERE id=? AND ${operation === "download" ? "status='VERIFIED'" : "status IN ('IN_PROGRESS','VERIFIED','FAILED')"}`)
    .bind(id, Date.now() + leaseMs, backupId).run();
  if (!result.meta.changes) {
    if (!await db.prepare("SELECT 1 FROM system_backups WHERE id=?").bind(backupId).first()) {
      throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup not found.");
    }
    throw new ApiError(409, "BACKUP_UNAVAILABLE", "This backup is no longer available for this action.");
  }
  return {
    async renew() {
      const updated = await db.prepare("UPDATE erp_backup_lifecycle_leases SET expires_at=? WHERE id=? AND expires_at>?")
        .bind(Date.now() + leaseMs, id, Date.now()).run();
      if (!updated.meta.changes) throw new ApiError(409, "BACKUP_LEASE_EXPIRED", "The backup transfer expired. Start the download again.");
    },
    async release() {
      await db.prepare("DELETE FROM erp_backup_lifecycle_leases WHERE id=?").bind(id).run();
    },
  };
}

const notInUse = `NOT EXISTS (SELECT 1 FROM erp_restore_jobs r WHERE r.phase NOT IN ('COMPLETE','FAILED')
  AND (r.backup_id=system_backups.id OR json_extract(r.checkpoint,'$.preBackupId')=system_backups.id))
  AND NOT EXISTS (SELECT 1 FROM erp_backup_lifecycle_leases l WHERE l.backup_id=system_backups.id AND l.expires_at>?)`;
const anotherRecoveryPoint = `(status='FAILED' OR EXISTS (SELECT 1 FROM system_backups other WHERE other.id<>system_backups.id
  AND other.status='VERIFIED' AND other.r2_key IS NOT NULL AND ${manifestDigest.replaceAll("table_counts", "other.table_counts")} IS NOT NULL))`;
const managedBackup = `(${catalogType}) IS NOT NULL AND (status='FAILED' OR (r2_key IS NOT NULL AND ${manifestDigest} IS NOT NULL))`;

async function claimDeletion(context: BackupAuditContext, id: string, actorId: string | null, cutoff?: string) {
  const { DB: db } = context.env;
  if (!z.uuid().safeParse(id).success) return false;
  const params = cutoff ? [id, Date.now(), cutoff] : [id, Date.now()];
  const results = await db.batch([
    db.prepare(`UPDATE system_backups SET status='DELETING' WHERE id=? AND ${eligible} AND ${managedBackup}
      AND ${anotherRecoveryPoint} AND ${notInUse}
      ${cutoff ? `AND ${catalogType} IN ('MANUAL','AUTOMATIC') AND datetime(created_at)<=datetime(?)` : ""}`).bind(...params),
    db.prepare(`INSERT INTO erp_backup_lifecycle_deletions (backup_id,actor_id,source)
      SELECT ?,?,? WHERE changes()=1`).bind(id, actorId, cutoff ? "RETENTION" : "MANUAL"),
  ]);
  return Boolean(results[0]?.meta.changes);
}

async function finishDeletion(context: BackupAuditContext, job: Deletion) {
  const { env } = context;
  const db = env.DB;
  const prefix = `recovery-v1/${job.backup_id}/`;
  const actorId = job.actor_id && await db.prepare("SELECT id FROM users WHERE id=?").bind(job.actor_id).first<string>("id");
  try {
    const bucket = privateBackupStorage(env);
    const page = await bucket.list({ prefix, limit: 100 });
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
    const remaining = await bucket.list({ prefix, limit: 1 });
    if (remaining.objects.length || remaining.truncated) return false;
    await db.batch([
      db.prepare("UPDATE system_backups SET status='DELETED',r2_key=NULL WHERE id=? AND status='DELETING'").bind(job.backup_id),
      db.prepare(`UPDATE erp_backup_lifecycle_deletions SET completed_at=CURRENT_TIMESTAMP,failure=NULL
        WHERE backup_id=? AND completed_at IS NULL`).bind(job.backup_id),
      await prepareSecurityAudit(context, {
        actorId, action: "ERP_BACKUP_DELETED", targetType: "BACKUP", targetId: job.backup_id, context: { source: job.source },
      }, `backup-deleted:${job.backup_id}`),
    ]);
    return true;
  } catch {
    await db.batch([
      db.prepare(`UPDATE erp_backup_lifecycle_deletions SET failure='Storage cleanup interrupted. Cleanup will retry.'
        WHERE backup_id=? AND completed_at IS NULL`).bind(job.backup_id),
      await prepareSecurityAudit(context, {
        actorId, action: "ERP_BACKUP_DELETION_INTERRUPTED", targetType: "BACKUP", targetId: job.backup_id,
        outcome: "FAILURE", context: { source: job.source },
      }, `backup-delete-interrupted:${job.backup_id}`),
    ]);
    throw new ApiError(503, "BACKUP_CLEANUP_INTERRUPTED", "Backup storage cleanup was interrupted. You can retry it.");
  }
}

const pendingDeletion = "SELECT backup_id,actor_id,source FROM erp_backup_lifecycle_deletions WHERE completed_at IS NULL";

export async function deleteBackup(context: BackupAuditContext, id: string, actorId: string) {
  const { env } = context;
  await requireBackupLifecycle(env.DB);
  privateBackupStorage(env);
  const status = await env.DB.prepare("SELECT status FROM system_backups WHERE id=?").bind(id).first<string>("status");
  if (!status) throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup not found.");
  if (status === "DELETED") return true;
  if (status !== "DELETING") await claimDeletion(context, id, actorId);
  const job = await env.DB.prepare(`${pendingDeletion} AND backup_id=?`).bind(id).first<Deletion>();
  if (!job) {
    if (await env.DB.prepare("SELECT 1 FROM system_backups WHERE id=? AND status='DELETED'").bind(id).first()) return true;
    throw new ApiError(409, "BACKUP_DELETION_PROTECTED",
      "Backups in use, legacy backups and the last verified recovery point cannot be deleted.");
  }
  return finishDeletion(context, job);
}

async function recordAutomaticFailure(context: BackupAuditContext, slot: Slot, error: ApiError) {
  const db = context.env.DB;
  await db.batch([
    db.prepare(`INSERT INTO system_backups (id,operation_id,created_at,backup_size_bytes,table_counts,status,created_by)
      VALUES (?,?,?,0,?,'FAILED',?) ON CONFLICT(id) DO UPDATE SET status='FAILED',table_counts=excluded.table_counts
      WHERE system_backups.status='IN_PROGRESS'`)
      .bind(slot.backup_id, slot.backup_id, slot.created_at, JSON.stringify({ type: "AUTOMATIC", reason: error.message }), slot.actor_id),
    await prepareSecurityAudit(context, { actorId: null, action: "ERP_BACKUP_FAILED", targetType: "BACKUP",
      targetId: slot.backup_id, outcome: "FAILURE", context: { type: "AUTOMATIC", reason: error.code },
    }, `backup:${slot.backup_id}`),
  ]);
}

async function runAutomaticBackup(context: BackupAuditContext, slot: Slot) {
  const { env } = context;
  const state = await env.DB.prepare("SELECT status FROM system_backups WHERE id=?").bind(slot.backup_id).first<string>("status");
  if (state && state !== "IN_PROGRESS") return;
  if (!state) {
    try {
      const progress = await readBackupProgress(env, slot.backup_id).catch(error => {
        if (error instanceof ApiError && error.code === "BACKUP_NOT_FOUND") return null;
        throw error;
      });
      await registerBackup(context, progress?.job ?? await startBackup(env, "AUTOMATIC", slot.actor_id, slot.backup_id));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code !== "BACKUP_ID_CONFLICT") await recordAutomaticFailure(context, slot, error);
      return;
    }
  }
  const lease = await holdBackup(env.DB, slot.backup_id, "advance");
  try {
    const job = await advanceBackup(env, slot.backup_id);
    if (job.phase === "READY" || job.phase === "FAILED") await recordOutcome(context, job, null);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "BACKUP_NOT_FOUND") await recordAutomaticFailure(context, slot, error);
    else if (error.code !== "BACKUP_STEP_CONCURRENT") throw error;
  } finally {
    await lease?.release();
  }
}

export async function runBackupLifecycle(env: Env, now: Date) {
  const db = env.DB;
  if (!await hasBackupLifecycle(db)) return;
  // Scheduled invocations have a platform wall-time limit of 15 minutes.
  await inWorkspaceRequest(db, () => processBackupLifecycle(env, now), Date.now() + leaseMs);
}

async function processBackupLifecycle(env: Env, now: Date) {
  const db = env.DB;
  const context: BackupAuditContext = { env, req: { header: () => undefined } };
  const settings = await configuredSettings(db);
  const pending = `SELECT s.backup_id,s.actor_id,s.created_at FROM erp_backup_lifecycle_slots s
    LEFT JOIN system_backups b ON b.id=s.backup_id WHERE b.id IS NULL OR b.status='IN_PROGRESS'`;
  let slot = await db.prepare(`${pending} LIMIT 1`).first<Slot>();
  if (!slot && settings?.enabled) {
    const key = scheduledBackupSlot(settings, now);
    if (key) {
      await db.prepare(`INSERT INTO erp_backup_lifecycle_slots (slot,backup_id,actor_id,created_at)
        SELECT ?,?,?,? WHERE NOT EXISTS (${pending}) AND EXISTS (
          SELECT 1 FROM erp_backup_lifecycle_settings WHERE id=1 AND enabled=1 AND frequency=? AND backup_time=? AND time_zone=?
          AND actor_id=?) ON CONFLICT(slot) DO NOTHING`)
        .bind(key, crypto.randomUUID(), settings.actorId, now.toISOString(), settings.frequency, settings.time, settings.timeZone, settings.actorId).run();
      slot = await db.prepare(`${pending} LIMIT 1`).first<Slot>();
    }
  }
  if (slot) {
    const leaseId = crypto.randomUUID();
    const nowMs = Date.now();
    const claim = await db.prepare(`UPDATE erp_backup_lifecycle_slots SET lease_id=?,lease_until=?
      WHERE backup_id=? AND (lease_until IS NULL OR lease_until<=?)`).bind(leaseId, nowMs + leaseMs, slot.backup_id, nowMs).run();
    if (claim.meta.changes) {
      try {
        await runAutomaticBackup(context, slot);
      } finally {
        await db.prepare("UPDATE erp_backup_lifecycle_slots SET lease_id=NULL,lease_until=NULL WHERE backup_id=? AND lease_id=?")
          .bind(slot.backup_id, leaseId).run();
      }
    }
    return;
  }

  if (!hasPrivateBackupStorage(env)) return;
  await db.prepare("DELETE FROM erp_backup_lifecycle_leases WHERE expires_at<=?").bind(Date.now()).run();
  const unfinished = await db.prepare(`${pendingDeletion} ORDER BY backup_id LIMIT 1`).first<Deletion>();
  if (unfinished) {
    await finishDeletion(context, unfinished);
    return;
  }
  // Delay routine cleanup while a capture is actively advancing. An abandoned
  // manual capture must not prevent indefinitely retaining the history.
  if (await db.prepare(`SELECT 1 FROM system_backups b JOIN erp_backup_lifecycle_leases l ON l.backup_id=b.id
    WHERE b.status='IN_PROGRESS' AND l.expires_at>? LIMIT 1`).bind(Date.now()).first()) return;
  const cutoff = new Date(now.getTime() - (settings?.retentionDays ?? defaultBackupSettings.retentionDays) * 86_400_000).toISOString();
  const candidate = await db.prepare(`SELECT id FROM system_backups WHERE ${eligible} AND ${managedBackup}
    AND ${catalogType} IN ('MANUAL','AUTOMATIC') AND datetime(created_at)<=datetime(?) AND ${anotherRecoveryPoint}
    AND ${notInUse} ORDER BY created_at LIMIT 1`).bind(cutoff, Date.now()).first<string>("id");
  if (candidate && await claimDeletion(context, candidate, null, cutoff)) {
    await finishDeletion(context, { backup_id: candidate, actor_id: null, source: "RETENTION" });
  }
}
