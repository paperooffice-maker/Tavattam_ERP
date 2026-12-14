import { getKolkataTodayIso, type PlanType } from "@tavattam/shared";
import { verifyPassword } from "../lib/crypto";
import { ApiError } from "../lib/http";
import { prepareSecurityAudit, writeSecurityAudit } from "../lib/security-audit";
import { advanceBackup, backupRecord, privateBackupStorage, readBackupProgress, startBackup } from "./erp-backup.service";
import { loadRecoveryManifest } from "./erp-backup-archive.service";
import { registerBackup, recordOutcome, type BackupAuditContext } from "./erp-backup-catalog.service";
import { hasPlanChangeSchema } from "./erp-maintenance.service";
import { readPlanChangeDependencies } from "./plan-change-preview.service";
import { PLAN_TOKENS, validateActivePlan } from "./plan-validator.service";

type Phase = "BACKUP" | "DRAINING" | "COMPLETE" | "FAILED" | "CANCELLED";
type Job = {
  id: string; actor_id: string; password_version: number; previous_plan: PlanType; requested_plan: PlanType;
  reason: string; backup_id: string; phase: Phase; expires_at: number; failure: string | null;
  effective_at: string | null; business_date: string | null;
};
type Request = { requestId: string; currentPlan: PlanType; requestedPlan: PlanType; password: string; reason: string };

const open = "phase IN ('BACKUP','DRAINING')";
const lifetimeMs = 30 * 60_000;
const stepLeaseMs = 120_000;
type Dependency = Awaited<ReturnType<typeof readPlanChangeDependencies>>[number];
const businessExit = new Set([
  "pendingTransfers","reservedFunds","employeeFunds","companyFunds","negativeBalances","walletObligations",
  "activeAttendance","activeOvertime","unfinishedSessions","activeTracking","salaryDue","salaryReview",
  "salaryReconciliation","advanceReconciliation",
]);
const basicEntry = new Set(["salaryDue","salaryReview","salaryReconciliation","advanceReconciliation","openVendorBills"]);
export function blockingDependencies(previous: PlanType, next: PlanType, dependencies: Dependency[]) {
  return dependencies.filter(({ code }) =>
    (previous === "BUSINESS" && next !== "BUSINESS" && businessExit.has(code)) ||
    (previous !== "BASIC" && next === "BASIC" && basicEntry.has(code)));
}

async function checkCompatibility(context: BackupAuditContext, previous: PlanType, next: PlanType, now = new Date()) {
  const active = await validateActivePlan(context.env);
  if (!active.valid || active.plan !== previous || previous === next) {
    throw new ApiError(409,"PLAN_PREVIEW_STALE","The active plan changed. Review the change again.");
  }
  const db = context.env.DB;
  const dependencies = await readPlanChangeDependencies(db,now.toISOString(),getKolkataTodayIso(now));
  const blockers = blockingDependencies(previous,next,dependencies);
  if (blockers.length) throw new ApiError(409,"PLAN_CHANGE_BLOCKED","Resolve the listed dependencies in the current plan before changing plans.",blockers);
  if (next === "BUSINESS" && await db.prepare(`SELECT 1 FROM financial_accounts WHERE
    (id='company-funds' AND (holder_type<>'COMPANY' OR project_id IS NOT NULL OR holder_employee_id IS NOT NULL))
    OR (project_id IS NULL AND holder_type='COMPANY' AND id<>'company-funds') LIMIT 1`).first()) {
    throw new ApiError(409,"COMPANY_WALLET_RECONCILIATION_REQUIRED","Resolve the existing company wallet identity before enabling Business.");
  }
}

async function readJob(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM erp_plan_change_jobs WHERE id=?").bind(id).first<Job>();
}

function owner(job: Job | null, actor: string) {
  if (!job || job.actor_id !== actor) throw new ApiError(404,"PLAN_CHANGE_NOT_FOUND","Plan change not found.");
  return job;
}

function audit(context: BackupAuditContext, job: Job, outcome: "SUCCESS" | "FAILURE", action: string, code?: string) {
  return prepareSecurityAudit(context,{
    actorId:job.actor_id,action,targetType:"ERP_PLAN",targetId:job.id,outcome,
    context:{ previousPlan:job.previous_plan,newPlan:job.requested_plan,reason:job.reason,backupId:job.backup_id,code:code ?? null },
  });
}

async function expirePlanChange(context: BackupAuditContext) {
  const db = context.env.DB;
  const job = await db.prepare(`SELECT * FROM erp_plan_change_jobs WHERE ${open} AND expires_at<=?`)
    .bind(Date.now()).first<Job>();
  if (!job) return;
  const failure = "Plan change expired. Review it again.";
  const marker = "plan-change-expired:" + job.id;
  const entry = await prepareSecurityAudit(context,{
    actorId:job.actor_id,action:"PLAN_CHANGE_EXPIRED",targetType:"ERP_PLAN",targetId:job.id,outcome:"FAILURE",
    context:{previousPlan:job.previous_plan,newPlan:job.requested_plan,reason:job.reason,backupId:job.backup_id},
  },marker);
  await db.batch([
    db.prepare(`UPDATE erp_plan_change_jobs SET phase='FAILED',failure=? WHERE id=? AND ${open} AND expires_at<=?`)
      .bind(failure,job.id,Date.now()),
    entry,
  ]);
}

async function state(context: BackupAuditContext, job: Job) {
  const progress = job.phase === "BACKUP" ? await readBackupProgress(context.env,job.backup_id).catch(error => {
    if (error instanceof ApiError && error.code === "BACKUP_NOT_FOUND") return null;
    throw error;
  }) : null;
  return {
    id:job.id,phase:job.phase,previousPlan:job.previous_plan,requestedPlan:job.requested_plan,backupId:job.backup_id,
    effectiveAt:job.effective_at,businessDate:job.business_date,failure:job.failure,
    backupProgress:progress ? backupRecord(progress.job).progress : undefined,
  };
}

export async function activePlanChange(context: BackupAuditContext, actor: string) {
  const db = context.env.DB;
  if (!await hasPlanChangeSchema(db)) return { configured:false, change:null, lastChange:null };
  const job = await db.prepare(`SELECT * FROM erp_plan_change_jobs WHERE actor_id=? AND ${open} AND expires_at>?`)
    .bind(actor,Date.now()).first<Job>();
  const lastChange = await db.prepare(`SELECT previous_plan AS previousPlan,requested_plan AS requestedPlan,
    effective_at AS effectiveAt,business_date AS businessDate FROM erp_plan_change_jobs
    WHERE phase='COMPLETE' ORDER BY effective_at DESC,rowid DESC LIMIT 1`).first();
  return { configured:true,change:job ? await state(context,job) : null,lastChange };
}

export async function requestPlanChange(context: BackupAuditContext, actor: string, input: Request) {
  const db = context.env.DB;
  if (!await hasPlanChangeSchema(db)) throw new ApiError(503,"PLAN_CHANGE_MIGRATION_REQUIRED","Apply migration 0114 before activating a plan.");
  const recentFailures = await db.prepare(`SELECT COUNT(*) AS count FROM security_audit_logs
    WHERE actor_id=? AND action='PLAN_CHANGE_REJECTED' AND outcome='FAILURE'
      AND json_extract(context_json,'$.code')='INVALID_CREDENTIALS' AND created_at>datetime('now','-15 minutes')`)
    .bind(actor).first<number>("count");
  if ((recentFailures ?? 0) >= 5) throw new ApiError(429,"PLAN_CONFIRMATION_RATE_LIMIT","Too many password attempts. Try again in 15 minutes.");
  const credentials = await db.prepare(`SELECT password_hash,password_version FROM users WHERE id=? AND role='SUPER_ADMIN' AND is_active=1`)
    .bind(actor).first<{ password_hash:string; password_version:number }>();
  if (!credentials || !await verifyPassword(input.password,credentials.password_hash)) {
    throw new ApiError(401,"INVALID_CREDENTIALS","Enter the current Super Admin password.");
  }
  await expirePlanChange(context);
  const prior = await readJob(db,input.requestId);
  if (prior) {
    owner(prior,actor);
    if (prior.previous_plan !== input.currentPlan || prior.requested_plan !== input.requestedPlan || prior.reason !== input.reason) {
      throw new ApiError(409,"PLAN_CHANGE_RETRY_CONFLICT","This request ID belongs to a different plan change.");
    }
    return state(context,prior);
  }
  privateBackupStorage(context.env);
  await checkCompatibility(context,input.currentPlan,input.requestedPlan);
  const job: Job = {
    id:input.requestId,actor_id:actor,password_version:credentials.password_version,previous_plan:input.currentPlan,
    requested_plan:input.requestedPlan,reason:input.reason,backup_id:crypto.randomUUID(),
    phase:"BACKUP",expires_at:Date.now()+lifetimeMs,effective_at:null,business_date:null,failure:null,
  };
  try {
    await db.batch([
      db.prepare(`INSERT INTO erp_plan_change_jobs(id,actor_id,password_version,previous_plan,requested_plan,reason,backup_id,phase,expires_at)
        VALUES (?,?,?,?,?,?,?,'BACKUP',?)`).bind(job.id,actor,job.password_version,job.previous_plan,job.requested_plan,job.reason,job.backup_id,job.expires_at),
      await audit(context,job,"SUCCESS","PLAN_CHANGE_REQUESTED"),
    ]);
  } catch (error) {
    if (/UNIQUE|ERP_RECOVERY_IN_PROGRESS/.test(String(error))) {
      const repeat = await readJob(db,job.id);
      if (repeat?.actor_id === actor && repeat.previous_plan === job.previous_plan &&
          repeat.requested_plan === job.requested_plan && repeat.reason === job.reason) return state(context,repeat);
      throw new ApiError(409,"PLAN_CHANGE_IN_PROGRESS","A plan change or recovery operation is already active.");
    }
    throw error;
  }
  return state(context,job);
}

async function commitChange(context: BackupAuditContext, job: Job, lease: string, expectedRevision: number) {
  const db = context.env.DB;
  const current = PLAN_TOKENS[job.previous_plan];
  const target = PLAN_TOKENS[job.requested_plan];
  const auditId = "plan-change:"+job.id;
  const auditStatement = await prepareSecurityAudit(context,{
    actorId:job.actor_id,action:"PLAN_CHANGE_COMMITTED",targetType:"ERP_PLAN",targetId:job.id,
    context:{previousPlan:job.previous_plan,newPlan:job.requested_plan,reason:job.reason,backupId:job.backup_id},
  },auditId);
  try {
    await db.batch([
      db.prepare(`INSERT INTO erp_restore_guard(id) SELECT CASE WHEN EXISTS (
        SELECT 1 FROM erp_plan_change_jobs j JOIN users u ON u.id=j.actor_id JOIN system_backups b ON b.id=j.backup_id
        WHERE j.id=? AND j.phase='DRAINING' AND j.lease_id=? AND j.expires_at>unixepoch()*1000
          AND u.is_active=1 AND u.role='SUPER_ADMIN' AND u.password_version=j.password_version AND b.status='VERIFIED'
      ) AND NOT EXISTS (SELECT 1 FROM erp_restore_requests)
        AND (SELECT revision FROM erp_backup_source_revision WHERE id=1)=?
        AND TRIM((SELECT plan_token FROM "Plan" LIMIT 1))=? THEN 1 ELSE 0 END`).bind(job.id,lease,expectedRevision,current),
      db.prepare(`UPDATE erp_plan_change_jobs SET phase='COMPLETE',effective_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        business_date=date('now','+330 minutes') WHERE id=?`).bind(job.id),
      ...(job.requested_plan === "BUSINESS" ? [
        db.prepare(`INSERT OR IGNORE INTO financial_accounts(id,holder_type,name,available_paise,reserved_paise)
          VALUES ('company-funds','COMPANY','Company Wallet',0,0)`),
        db.prepare("INSERT OR IGNORE INTO attendance_settings (id,tracking_enabled,updated_by) VALUES ('default',0,?)").bind(job.actor_id),
        db.prepare("INSERT OR IGNORE INTO office_attendance_settings (id,updated_by) VALUES ('default',?)").bind(job.actor_id),
      ] : []),
      db.prepare('UPDATE "Plan" SET plan_token=?').bind(target),
      db.prepare(`INSERT INTO employee_salary_plan_transitions(plan,observed_at,effective_date)
        SELECT requested_plan,effective_at,business_date FROM erp_plan_change_jobs WHERE id=?`).bind(job.id),
      ...(job.previous_plan === "BUSINESS" && job.requested_plan !== "BUSINESS" ? [
        db.prepare(`UPDATE employee_tracking_sessions SET session_status='COMPLETED',stop_reason='MODE_CHANGED',
          actual_end_time=MIN(configured_cutoff_at,(SELECT effective_at FROM erp_plan_change_jobs WHERE id=?)),
          updated_at=CURRENT_TIMESTAMP WHERE session_status='ACTIVE'`).bind(job.id),
      ] : []),
      auditStatement,
      db.prepare(`UPDATE security_audit_logs SET context_json=json_set(context_json,
        '$.effectiveAt',(SELECT effective_at FROM erp_plan_change_jobs WHERE id=?),
        '$.businessDate',(SELECT business_date FROM erp_plan_change_jobs WHERE id=?)) WHERE id=?`).bind(job.id,job.id,auditId),
      db.prepare("DELETE FROM erp_restore_guard WHERE id=1"),
    ]);
  } catch (error) {
    if (String(error).includes("erp_restore_guard")) {
      throw new ApiError(409,"PLAN_CHANGE_SOURCE_CHANGED","The workspace, backup or authorization changed. Review the plan and create a fresh backup.");
    }
    throw error;
  }
}

export async function advancePlanChange(context: BackupAuditContext, actor: string, id: string) {
  const db = context.env.DB;
  if (!await hasPlanChangeSchema(db)) throw new ApiError(503,"PLAN_CHANGE_MIGRATION_REQUIRED","Apply migration 0114 before activating a plan.");
  await expirePlanChange(context);
  const job = owner(await readJob(db,id),actor);
  if (job.phase !== "BACKUP" && job.phase !== "DRAINING") return state(context,job);
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claim = await db.prepare(`UPDATE erp_plan_change_jobs SET lease_id=?,lease_until=?
    WHERE id=? AND phase=? AND expires_at>? AND (lease_until IS NULL OR lease_until<=?)`)
    .bind(lease,now+stepLeaseMs,id,job.phase,now,now).run();
  if (!claim.meta.changes) throw new ApiError(409,"PLAN_CHANGE_STEP_BUSY","The plan change is already being processed. Retry in a moment.");
  try {
    if (job.phase === "BACKUP") {
      const previous = await readBackupProgress(context.env,job.backup_id).catch(error => {
        if (error instanceof ApiError && error.code === "BACKUP_NOT_FOUND") return null;
        throw error;
      });
      const backup = previous?.job ?? await startBackup(context.env,"PRE_UPDATE",actor,job.backup_id);
      await registerBackup(context,backup);
      const progress = await advanceBackup(context.env,job.backup_id);
      if (progress.phase === "FAILED" || progress.phase === "READY") await recordOutcome(context,progress);
      if (progress.phase === "FAILED") throw new ApiError(409,"PLAN_BACKUP_FAILED",progress.failure ?? "The pre-change backup failed verification.");
      if (progress.phase === "READY") await db.prepare(`UPDATE erp_plan_change_jobs SET phase='DRAINING'
        WHERE id=? AND phase='BACKUP' AND lease_id=? AND expires_at>?`).bind(id,lease,Date.now()).run();
    } else {
      await db.prepare("DELETE FROM erp_restore_requests WHERE expires_at<=?").bind(Date.now()).run();
      if (!await db.prepare("SELECT 1 FROM erp_restore_requests LIMIT 1").first()) {
        const { job: backup } = await readBackupProgress(context.env,job.backup_id);
        if (backup.phase !== "READY" || backup.type !== "PRE_UPDATE" || backup.actorId !== actor || !backup.manifest) {
          throw new ApiError(409,"PLAN_BACKUP_REQUIRED","A verified pre-change recovery backup is required.");
        }
        const archive = await loadRecoveryManifest(context.env,job.backup_id);
        if (archive.checksum !== backup.manifest.sha256 || archive.manifest.type !== "PRE_UPDATE") {
          throw new ApiError(409,"PLAN_BACKUP_REQUIRED","The recovery manifest changed. Review the plan and create a fresh backup.");
        }
        await checkCompatibility(context,job.previous_plan,job.requested_plan);
        // The one revision after validation belongs to the idempotent ERP_BACKUP_VERIFIED audit entry.
        await commitChange(context,job,lease,Number(backup.revision)+1);
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === "BACKUP_STEP_CONCURRENT") throw error;
    const code = error instanceof ApiError ? error.code : "PLAN_CHANGE_FAILED";
    const failure = error instanceof ApiError ? error.message : "The plan change failed. Review the workspace and try again.";
    await db.batch([
      db.prepare("UPDATE erp_plan_change_jobs SET phase='FAILED',failure=? WHERE id=? AND lease_id=? AND phase IN ('BACKUP','DRAINING')")
        .bind(failure,id,lease),
      await audit(context,job,"FAILURE","PLAN_CHANGE_FAILED",code),
    ]);
    if (error instanceof ApiError) throw error;
    throw new ApiError(503,code,failure);
  } finally {
    await db.prepare("UPDATE erp_plan_change_jobs SET lease_id=NULL,lease_until=NULL WHERE id=? AND lease_id=?").bind(id,lease).run();
  }
  return state(context,owner(await readJob(db,id),actor));
}

export async function cancelPlanChange(context: BackupAuditContext, actor: string, id: string) {
  const db = context.env.DB;
  if (!await hasPlanChangeSchema(db)) throw new ApiError(503,"PLAN_CHANGE_MIGRATION_REQUIRED","Apply migration 0114 before activating a plan.");
  const job = owner(await readJob(db,id),actor);
  if (job.phase === "COMPLETE") throw new ApiError(409,"PLAN_CHANGE_COMMITTED","The change has already committed.");
  const cancelled = await db.prepare(`UPDATE erp_plan_change_jobs SET phase='CANCELLED'
    WHERE id=? AND ${open} AND (lease_until IS NULL OR lease_until<=?)`).bind(id,Date.now()).run();
  if (!cancelled.meta.changes && (job.phase === "BACKUP" || job.phase === "DRAINING")) {
    throw new ApiError(409,"PLAN_CHANGE_STEP_BUSY","The plan change is currently being processed. Try again in a moment.");
  }
  if (cancelled.meta.changes) await writeSecurityAudit(context,{
    actorId:actor,action:"PLAN_CHANGE_CANCELLED",targetType:"ERP_PLAN",targetId:id,
    context:{previousPlan:job.previous_plan,newPlan:job.requested_plan,reason:job.reason},
  });
  return state(context,owner(await readJob(db,id),actor));
}
