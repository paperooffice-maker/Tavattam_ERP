import { validateActivePlan } from "./plan-validator.service";
import { z } from "zod";
import { sha256 } from "../lib/crypto";
import { ApiError } from "../lib/http";
import type { Env } from "../types";
import { corruptBackup, loadRecoveryManifest, readRecoveryArtifact, type RecoveryManifest } from "./erp-backup-archive.service";
import { backupLifecyclePrefix, planChangeInfrastructurePrefix, resetInfrastructurePrefix, backupSchemaSql, mapBackupFileReferences, type BackupRow } from "./erp-backup.service";
import { hasPlanChangeSchema, hasRestoreSchema } from "./system-integrity.service";

const rowSchema = z.array(z.object({
  rowid: z.string().regex(/^-?\d+$/),
  values: z.array(z.union([
    z.tuple([z.literal("null"), z.null()]),
    z.tuple([z.literal("integer"), z.string().regex(/^-?\d+$/)]),
    z.tuple([z.literal("real"), z.number()]),
    z.tuple([z.literal("text"), z.string()]),
    z.tuple([z.literal("blob"), z.string().regex(/^(?:[A-F0-9]{2})*$/)]),
  ])),
}));
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const keepTables = new Set(["Plan", "security_audit_logs"]);
const isRecoverySchema = (name: string, table: string) => [name, table].some(value => value === "password_reset_tokens" || value === "erp_owner_unclassified_admins" || value.startsWith("erp_restore_") || value.startsWith(backupLifecyclePrefix) || value.startsWith(resetInfrastructurePrefix) || value.startsWith(planChangeInfrastructurePrefix));
const recoveryMigrations = ["0109_erp_backup_restore.sql", "0110_erp_backup_lifecycle.sql", "0111_erp_safe_reset.sql", "0112_owner_account_hierarchy.sql", "0114_erp_plan_change_jobs.sql"];
const resetRuntimeTables = ["task_activity_logs", "project_task_labour_assignments", "attendance_rules",
  "attendance_rule_assignments", "attendance_rule_history", "attendance_deduction_audit_logs"];
function absentLegacyRuntimeTables(manifest: RecoveryManifest) {
  return manifest.migrations.includes("0111_erp_safe_reset.sql") ? [] :
    resetRuntimeTables.filter(table => !manifest.schema.some(row => row.type === "table" && row.name === table));
}
type Phase = "DRAINING" | "PRE_BACKUP" | "FILES" | "ROWS" | "APPLY" | "APPLIED" | "COMPLETE" | "FAILED";
type Checkpoint = {
  manifestChecksum: string; preBackupId?: string; file?: number; part?: number; uploadId?: string;
  uploaded?: R2UploadedPart[]; checked?: number; table?: number; rows?: number; reason?: string;
  fileVersions?: string[]; postCheck?: number;
};
type Job = { id: string; actor_id: string; backup_id: string; phase: Phase; checkpoint: string };
type Archive = Awaited<ReturnType<typeof loadRecoveryManifest>>;
type Hooks = {
  startPreBackup(id: string): Promise<void>;
  advancePreBackup(id: string): Promise<{ status: string; reason: string | null }>;
  audit(action: string, id: string, outcome: "SUCCESS" | "FAILURE"): Promise<D1PreparedStatement>;
};

export function restoreState(job: Job) {
  const state = JSON.parse(job.checkpoint) as Checkpoint;
  return { id: job.id, backupId: job.backup_id, phase: job.phase, preBackupId: state.preBackupId, reason: state.reason };
}

export async function activeRestore(db: D1Database) {
  if (!await hasRestoreSchema(db)) return null;
  return db.prepare("SELECT * FROM erp_restore_jobs WHERE phase NOT IN ('COMPLETE','FAILED')").first<Job>();
}

async function getJob(db: D1Database, id: string) {
  const job = await db.prepare("SELECT * FROM erp_restore_jobs WHERE id=?").bind(id).first<Job>();
  if (!job) throw new ApiError(404, "RESTORE_NOT_FOUND", "Restore job not found.");
  return job;
}

async function ensureCompatibility(db: D1Database, manifest: RecoveryManifest) {
  const [schema, migration] = await db.batch<{ name: string; tbl_name: string; sql?: string }>([
    db.prepare(backupSchemaSql), db.prepare("SELECT name FROM d1_migrations ORDER BY id"),
  ]);
  const absentLegacyTables = absentLegacyRuntimeTables(manifest);
  if (manifest.migrations.includes("0114_erp_plan_change_jobs.sql") &&
      !(migration?.results ?? []).some(row => row.name === "0114_erp_plan_change_jobs.sql")) {
    throw new ApiError(409,"RESTORE_SCHEMA_MISMATCH","Apply the plan transition migration before restoring this backup.");
  }
  const expenseMigration = "0113_expense_only_payment_sources.sql";
  const acceptingEarlierSources = (migration?.results ?? []).some(row => row.name === expenseMigration) &&
    !manifest.migrations.includes(expenseMigration);
  const nullableAccounts: Record<string, string> = {
    employee_payments: "source_account_id", vendor_payments: "source_account_id",
    labour_worker_advances: "account_id", reimbursement_payments: "source_account_id",
  };
  const filter = <T extends { name: string; tbl_name: string; sql?: string }>(rows: T[]) => rows
    .filter(row => !isRecoverySchema(row.name,row.tbl_name) && !absentLegacyTables.includes(row.tbl_name))
    .map(row => {
      const column = acceptingEarlierSources && nullableAccounts[row.name];
      if (!column || typeof row.sql !== "string") return row;
      return { ...row, sql: row.sql.replace(new RegExp("(\x60?" + column + "\x60? text) not null", "i"), "$1") };
    });
  const current = (migration?.results ?? []).map(row => row.name).filter(name => !recoveryMigrations.includes(name) && !(acceptingEarlierSources && name === expenseMigration));
  if (!schema || JSON.stringify(filter(schema.results)) !== JSON.stringify(filter(manifest.schema)) ||
    JSON.stringify(current) !== JSON.stringify(manifest.migrations.filter(name => !recoveryMigrations.includes(name)))) {
    throw new ApiError(409, "RESTORE_SCHEMA_MISMATCH", "This backup is incompatible with the current database schema.");
  }
}

export async function startRestore(env: Env, backupId: string, actorId: string, hooks: Pick<Hooks, "audit">) {
  if (!await hasRestoreSchema(env.DB)) throw new ApiError(503, "RESTORE_MIGRATION_REQUIRED", "Apply the backup restoration migration before restoring.");
  const archive = await loadRecoveryManifest(env, backupId);
  await ensureCompatibility(env.DB, archive.manifest);
  const id = crypto.randomUUID();
  const checkpoint: Checkpoint = { manifestChecksum: archive.checksum };
  // The singleton index arbitrates concurrent restore requests. The audit row is
  // inserted only when this request claimed maintenance.
  const audit = await hooks.audit("ERP_RESTORE_STARTED", id, "SUCCESS");
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO erp_restore_jobs(id,backup_id,actor_id,phase,checkpoint)
      VALUES(?,?,?,'DRAINING',?)`).bind(id, backupId, actorId, JSON.stringify(checkpoint)),
    audit,
  ]).catch(error => {
    if (String(error).includes("ERP_PLAN_CHANGE_IN_PROGRESS")) {
      throw new ApiError(409,"PLAN_CHANGE_IN_PROGRESS","Finish or cancel the active plan change before restoring.");
    }
    if (String(error).includes("ERP_RESET_IN_PROGRESS")) {
      throw new ApiError(409, "RESET_IN_PROGRESS", "Finish the active workspace reset before starting restoration.");
    }
    if (String(error).includes("ERP_BACKUP_SOURCE_UNAVAILABLE")) {
      throw new ApiError(409, "BACKUP_SOURCE_UNAVAILABLE", "The selected backup is no longer available to restore.");
    }
    if (/erp_restore_jobs_maintenance|UNIQUE constraint failed/i.test(String(error))) {
      throw new ApiError(409, "RESTORE_IN_PROGRESS", "A restore already has the workspace in maintenance mode.");
    }
    throw error;
  });
  return restoreState(await getJob(env.DB, id));
}

async function saveCheckpoint(db: D1Database, job: Job, phase: Phase, next: Checkpoint) {
  const result = await db.prepare(`UPDATE erp_restore_jobs SET phase=?,checkpoint=?,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND phase=? AND checkpoint=?`)
    .bind(phase, JSON.stringify(next), job.id, job.phase, job.checkpoint).run();
  return Boolean(result.meta.changes);
}

function restoredKey(id: string, source: string, index: number) {
  const suffix = `.restored-${id}`;
  return new TextEncoder().encode(source + suffix).length <= 1024 ? source + suffix : `restore/${id}/${index}`;
}

async function restoreFile(env: Env, job: Job, state: Checkpoint, archive: Archive) {
  const index = state.file ?? 0;
  const file = archive.manifest.files[index];
  if (!file) return saveCheckpoint(env.DB, job, "ROWS", { ...state, table: 0, part: 0, rows: 0 });
  const key = restoredKey(job.id, file.sourceKey, index);
  const httpMetadata = file.httpMetadata ? new Headers(Object.entries(file.httpMetadata)
    .filter(([name]) => name !== "cacheExpiry")
    .map(([name, value]) => [name.replace(/[A-Z]/g, char => "-" + char.toLowerCase()), value])) : undefined;
  const options = { httpMetadata, customMetadata: file.customMetadata };
  const stored = await env.DOCUMENTS.head(key);
  if (stored) {
    if (stored.size !== file.size) throw corruptBackup();
    const checked = state.checked ?? 0;
    const part = file.parts[checked];
    if (part) {
      const offset = file.parts.slice(0, checked).reduce((sum, segment) => sum + segment.bytes, 0);
      const object = await env.DOCUMENTS.get(key, part.bytes ? { range: { offset, length: part.bytes } } : {});
      if (!object || await sha256(await object.arrayBuffer()) !== part.sha256) throw corruptBackup();
      return saveCheckpoint(env.DB, job, "FILES", { ...state, checked: checked + 1 });
    }
    return saveCheckpoint(env.DB, job, "FILES", {
      ...state, file: index + 1, part: 0, checked: undefined, uploadId: undefined, uploaded: undefined,
      fileVersions: [...(state.fileVersions ?? []), stored.version],
    });
  }
  // Backup chunks are at most four MiB. Pair them for compliant eight MiB multipart parts.
  if (!state.uploadId && file.parts.length > 2) {
    const upload = await env.DOCUMENTS.createMultipartUpload(key, options);
    const accepted = await saveCheckpoint(env.DB, job, "FILES", { ...state, uploadId: upload.uploadId, uploaded: [] });
    if (!accepted) await upload.abort().catch(() => undefined);
    return;
  }
  const position = state.part ?? 0;
  const parts = file.parts.slice(position, position + 2);
  if (!parts.length && state.uploadId) {
    const upload = env.DOCUMENTS.resumeMultipartUpload(key, state.uploadId);
    try { await upload.complete(state.uploaded!); }
    catch (error) { if (!await env.DOCUMENTS.head(key)) throw error; }
    return;
  }
  if (!parts.length || parts.some(part => part.bytes > 4 * 1024 * 1024)) throw corruptBackup();
  const chunks = await Promise.all(parts.map(part => readRecoveryArtifact(archive.bucket, part)));
  const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  }
  if (!state.uploadId) {
    await env.DOCUMENTS.put(key, body, options);
    return;
  }
  const upload = env.DOCUMENTS.resumeMultipartUpload(key, state.uploadId);
  const uploaded = await upload.uploadPart(position / 2 + 1, body);
  return saveCheckpoint(env.DB, job, "FILES", { ...state, part: position + parts.length, uploaded: [...state.uploaded!, uploaded] });
}

async function stageRows(env: Env, job: Job, state: Checkpoint, archive: Archive) {
  const index = state.table ?? 0;
  const table = archive.manifest.tables[index];
  if (!table) return saveCheckpoint(env.DB, job, "APPLY", state);
  if (table.columns.length === 0 && (table.rows || table.parts.length)) throw corruptBackup();
  const partIndex = state.part ?? 0;
  const part = table.parts[partIndex];
  if (!part) {
    if ((state.rows ?? 0) !== table.rows) throw corruptBackup();
    return saveCheckpoint(env.DB, job, "ROWS", { ...state, table: index + 1, part: 0, rows: 0 });
  }
  const bytes = await readRecoveryArtifact(archive.bucket, part);
  let rows: BackupRow[];
  try { rows = rowSchema.parse(JSON.parse(new TextDecoder().decode(bytes))); }
  catch { throw corruptBackup(); }
  if (rows.length === 0 || rows.some(row => row.values.length !== table.columns.length)) throw corruptBackup();
  const files = new Map(archive.manifest.files.map((file, i) => [file.sourceKey, restoredKey(job.id, file.sourceKey, i)]));
  try {
    for (const row of rows) mapBackupFileReferences(table.name, table.columns, row.values, source => {
      const key = files.get(source);
      if (!key) throw corruptBackup();
      return key;
    });
  } catch {
    throw corruptBackup();
  }
  // Destination recovery records are preserved, but their archive parts must still validate.
  if (!keepTables.has(table.name) || (table.name === "security_audit_logs" && !archive.manifest.migrations.includes("0112_owner_account_hierarchy.sql"))) {
    const payload = JSON.stringify(rows);
    if (new TextEncoder().encode(payload).length > 1_900_000) {
      throw new ApiError(422, "RESTORE_ROW_LIMIT", "One database backup part exceeds the restore staging limit.");
    }
    await env.DB.prepare(`INSERT INTO erp_restore_rows(job_id,table_name,part,payload)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM erp_restore_jobs WHERE id=? AND phase='ROWS' AND checkpoint=?)
      ON CONFLICT DO NOTHING`).bind(job.id, table.name, partIndex, payload, job.id, job.checkpoint).run();
  }
  return saveCheckpoint(env.DB, job, "ROWS", { ...state, part: partIndex + 1, rows: (state.rows ?? 0) + rows.length });
}

const stagedValue = (index: number) => {
  const type = `json_extract(entry.value, '$.values[${index}][0]')`;
  const value = `json_extract(entry.value, '$.values[${index}][1]')`;
  return `CASE ${type} WHEN 'integer' THEN CAST(${value} AS INTEGER) WHEN 'real' THEN CAST(${value} AS REAL)
    WHEN 'blob' THEN unhex(${value}) ELSE ${value} END`;
};

const stagedRows = "FROM erp_restore_rows staged, json_each(staged.payload) entry WHERE staged.job_id=? AND staged.table_name=?";

async function restoreDatabase(env: Env, job: Job, archive: Archive) {
  const db = env.DB;
  const destinationPlan = await validateActivePlan(env);
  const tables = archive.manifest.tables.filter(table => !keepTables.has(table.name));
  const expectedNames = new Set(archive.manifest.schema.filter(row => row.type === "table" &&
    !["d1_migrations", "sessions", "password_reset_tokens", "system_backups", "erp_backup_source_revision"].includes(row.name) &&
    !isRecoverySchema(row.name, row.tbl_name) && !keepTables.has(row.name)).map(row => row.name));
  if (tables.length - Number(tables.some(table => table.name === "sqlite_sequence")) !== expectedNames.size ||
    tables.some(table => table.name !== "sqlite_sequence" && !expectedNames.has(table.name))) throw corruptBackup();
  const triggers = archive.manifest.schema.filter(row => row.type === "trigger" && !isRecoverySchema(row.name, row.tbl_name));
  const ownerColumns = ["department_id", "department", "address", "emergency_contact_number", "bank_account_holder_name",
    "bank_account_number", "bank_name", "bank_ifsc_code", "bank_branch_name", "avatar_url", "avatar_r2_key"];
  const userTable = tables.find(table => table.name === "users");
  const ownerFields = ownerColumns.filter(column => userTable?.columns.includes(column));
  const userIdIndex = userTable?.columns.indexOf("id") ?? -1;
  const originalDepartment = await db.prepare("SELECT department_id FROM users WHERE id=?").bind(job.actor_id).first<string>("department_id");
  const legacyTables = absentLegacyRuntimeTables(archive.manifest);
  const currentLegacyTables = legacyTables.length ? (await db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name IN (SELECT value FROM json_each(?))",
  ).bind(JSON.stringify(legacyTables)).all<{ name: string }>()).results : [];
  const hasPasswordTokens = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='password_reset_tokens'").first();
  const statements = [
    db.prepare("PRAGMA defer_foreign_keys=ON"),
    db.prepare(`INSERT INTO erp_restore_guard(id) SELECT CASE WHEN EXISTS (
        SELECT 1 FROM erp_restore_jobs WHERE id=? AND phase='APPLY' AND checkpoint=?
      ) AND NOT EXISTS (SELECT 1 FROM erp_restore_requests) THEN 1 ELSE 0 END`).bind(job.id, job.checkpoint),
    ...triggers.map(row => db.prepare(`DROP TRIGGER ${quote(row.name)}`)),
    db.prepare("DELETE FROM sessions WHERE user_id <> ?").bind(job.actor_id),
    ...(hasPasswordTokens ? [db.prepare("DELETE FROM password_reset_tokens")] : []),
    // Keep the authenticated recovery account and clear its link to a department
    // that may only exist in the current workspace.
    db.prepare("UPDATE users SET department_id=NULL WHERE id=?").bind(job.actor_id),
    ...currentLegacyTables.map(table => db.prepare(`DELETE FROM ${quote(table.name)}`)),
    ...tables.map(table => table.name === "users"
      ? db.prepare("DELETE FROM users WHERE id<>?").bind(job.actor_id)
      : db.prepare(`DELETE FROM ${quote(table.name)}`)),
  ];
  for (const table of tables) {
    if (!table.rows) continue;
    if (table.name === "sqlite_sequence") statements.push(db.prepare("DELETE FROM sqlite_sequence"));
    const id = table.columns.indexOf("id");
    const users = table.name === "users";
    const where = users ? ` AND ${stagedValue(id)} <> ?` : "";
    statements.push(db.prepare(`INSERT INTO ${quote(table.name)} (${users ? "" : "rowid,"}${table.columns.map(quote).join(",")})
      SELECT ${users ? "" : "CAST(json_extract(entry.value,'$.rowid') AS INTEGER),"}${table.columns.map((_, i) => stagedValue(i)).join(",")}
      ${stagedRows}${where} ORDER BY staged.part,CAST(entry.key AS INTEGER)`)
      .bind(job.id, table.name, ...(where ? [job.actor_id] : [])));
  }
  if (!archive.manifest.migrations.includes("0112_owner_account_hierarchy.sql") &&
    await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='erp_owner_unclassified_admins'").first()) {
    // Apply the same conservative classification to restored pre-hierarchy users.
    // Their creation evidence is read from the archive because current audit history is preserved.
    const archivedAudits = archive.manifest.tables.find(table => table.name === "security_audit_logs");
    if (archivedAudits?.rows) {
      const position = (field: string) => archivedAudits.columns.indexOf(field);
      const value = (field: string) => stagedValue(position(field));
      statements.push(db.prepare(`UPDATE users SET role='OWNER' WHERE role='ADMIN'
        AND NOT EXISTS (SELECT 1 FROM employees WHERE user_id=users.id)
        AND NOT EXISTS (SELECT 1 FROM clients WHERE user_id=users.id)
        AND EXISTS (SELECT 1 ${stagedRows} AND ${value("target_id")}=users.id AND ${value("target_type")}='USER'
          AND ${value("action")}='USER_CREATED' AND ${value("outcome")}='SUCCESS'
          AND json_extract(CASE WHEN json_valid(${value("context_json")}) THEN ${value("context_json")} ELSE '{}' END,'$.role')='ADMIN')
        AND NOT EXISTS (SELECT 1 ${stagedRows} AND ${value("target_id")}=users.id AND ${value("target_type")}='USER'
          AND ${value("action")} IN ('USER_ROLE_CHANGED','EMPLOYEE_DELETED'))`)
        .bind(job.id, "security_audit_logs", job.id, "security_audit_logs"));
    }
  }
  statements.push(
    db.prepare("UPDATE users SET department_id=(SELECT id FROM departments WHERE id=?) WHERE id=?").bind(originalDepartment, job.actor_id),
    ...(archive.manifest.type === "PRE_RESET" && userIdIndex >= 0 && ownerFields.length ? [
      db.prepare(`WITH owner AS (SELECT ${ownerFields.map(column =>
        `${stagedValue(userTable!.columns.indexOf(column))} AS ${quote(column)}`).join(",")}
        ${stagedRows} AND ${stagedValue(userIdIndex)}=?)
        UPDATE users SET (${ownerFields.map(quote).join(",")})=(SELECT ${ownerFields.map(quote).join(",")} FROM owner)
        WHERE id=? AND EXISTS (SELECT 1 FROM owner)`).bind(job.id, "users", job.actor_id, job.actor_id),
    ] : []),
    db.prepare("UPDATE security_audit_logs SET actor_id=NULL WHERE actor_id NOT IN (SELECT id FROM users)"),
    ...(archive.manifest.type === "PRE_RESET" ? [db.prepare(`UPDATE security_audit_logs
      SET actor_id=(SELECT id FROM users WHERE id=json_extract(security_audit_logs.context_json,'$.preResetActorId'))
      WHERE actor_id IS NULL AND json_valid(context_json)`)] : []),
    ...tables.filter(table => table.name !== "users").map(table => db.prepare(`INSERT INTO erp_restore_guard(id)
      SELECT 0 WHERE (SELECT COUNT(*) FROM ${quote(table.name)}) <> ?`).bind(table.rows)),
    db.prepare("INSERT INTO erp_restore_guard(id) SELECT 0 WHERE EXISTS (SELECT 1 FROM pragma_foreign_key_check)"),
  );
  const accounts = tables.find(table => table.name === "financial_accounts");
  if (accounts) {
    const field = (name: string) => stagedValue(accounts.columns.indexOf(name));
    statements.push(db.prepare(`INSERT INTO erp_restore_guard(id) SELECT 0 WHERE EXISTS (
      SELECT 1 ${stagedRows} AND NOT EXISTS (SELECT 1 FROM financial_accounts a
        WHERE a.id=${field("id")} AND a.available_paise=${field("available_paise")} AND a.reserved_paise=${field("reserved_paise")}))`)
      .bind(job.id, accounts.name));
  }
  if (destinationPlan.valid && destinationPlan.plan && tables.some(table => table.name === "employee_salary_plan_transitions")) {
    statements.push(db.prepare(`INSERT INTO employee_salary_plan_transitions(plan,observed_at,effective_date)
      SELECT ?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),date('now','+330 minutes') WHERE (SELECT plan FROM employee_salary_plan_transitions ORDER BY id DESC LIMIT 1) IS NOT ?`)
      .bind(destinationPlan.plan,destinationPlan.plan));
  }
  if (destinationPlan.valid && !destinationPlan.features.includes("employee_tracking") &&
      tables.some(table => table.name === "employee_tracking_sessions") && await hasPlanChangeSchema(db)) {
    statements.push(db.prepare(`UPDATE employee_tracking_sessions SET session_status='COMPLETED',stop_reason='MODE_CHANGED',
      actual_end_time=MIN(configured_cutoff_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),updated_at=CURRENT_TIMESTAMP
      WHERE session_status='ACTIVE'`));
  }
  // Run normal write guards only after historical data exists again.
  statements.push(...triggers.map(row => db.prepare(row.sql)),
    db.prepare("UPDATE erp_backup_source_revision SET revision=revision+1 WHERE id=1"),
    db.prepare("DELETE FROM erp_restore_guard WHERE id=1"),
    db.prepare("UPDATE erp_restore_jobs SET phase='APPLIED',updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(job.id));
  // D1 executes this as one transaction. A timeout or a SQL error rolls back
  // the writes and leaves the same staged rows available for retry.
  await db.batch(statements);
}

export async function advanceRestore(env: Env, id: string, actorId: string, hooks: Hooks) {
  const job = await getJob(env.DB, id);
  if (job.actor_id !== actorId) throw new ApiError(403, "RESTORE_OWNER_REQUIRED", "Only the Super Admin who started this restore can continue it.");
  if (job.phase === "COMPLETE" || job.phase === "FAILED") return restoreState(job);
  const state = JSON.parse(job.checkpoint) as Checkpoint;
  try {
    if (job.phase === "DRAINING") {
      const hasExpiringRequests = await env.DB.prepare("SELECT 1 FROM pragma_table_info('erp_restore_requests') WHERE name='expires_at'").first();
      if (hasExpiringRequests) await env.DB.prepare("DELETE FROM erp_restore_requests WHERE expires_at<=?").bind(Date.now()).run();
      if (await env.DB.prepare("SELECT 1 FROM erp_restore_requests LIMIT 1").first()) return restoreState(job);
      state.preBackupId ??= crypto.randomUUID();
      await saveCheckpoint(env.DB, job, "PRE_BACKUP", state);
    } else if (job.phase === "PRE_BACKUP") {
      await hooks.startPreBackup(state.preBackupId!);
      const preBackup = await hooks.advancePreBackup(state.preBackupId!);
      if (preBackup.status === "FAILED") {
        throw new ApiError(409, "PRE_RESTORE_BACKUP_FAILED", preBackup.reason ?? "The pre-restore backup did not verify.");
      }
      if (preBackup.status === "VERIFIED") await saveCheckpoint(env.DB, job, "FILES", state);
    } else {
      const archive = await loadRecoveryManifest(env, job.backup_id);
      if (archive.checksum !== state.manifestChecksum) throw corruptBackup();
      if (job.phase === "FILES") await restoreFile(env, job, state, archive);
      if (job.phase === "ROWS") await stageRows(env, job, state, archive);
      if (job.phase === "APPLY") {
        await ensureCompatibility(env.DB, archive.manifest);
        await restoreDatabase(env, job, archive);
      }
      if (job.phase === "APPLIED") {
        const cursor = state.postCheck ?? 0;
        const files = archive.manifest.files.slice(cursor, cursor + 12);
        for (const [index, file] of files.entries()) {
          const restored = await env.DOCUMENTS.head(restoredKey(job.id, file.sourceKey, cursor + index));
          if (!restored || restored.size !== file.size || restored.version !== state.fileVersions?.[cursor + index]) {
            throw new ApiError(409, "RESTORE_ATTACHMENT_CHECK_FAILED", "A restored attachment is unavailable. The workspace remains in maintenance mode.");
          }
        }
        if (cursor + files.length < archive.manifest.files.length) {
          await saveCheckpoint(env.DB, job, "APPLIED", { ...state, postCheck: cursor + files.length });
          return restoreState(await getJob(env.DB, id));
        }
        const result = await env.DB.prepare("PRAGMA quick_check").all<{ quick_check: string }>();
        if (result.results.length !== 1 || result.results[0]?.quick_check !== "ok") {
          throw new ApiError(409, "RESTORE_INTEGRITY_FAILED", "The database integrity check did not pass. The workspace is still in maintenance mode.");
        }
        const audit = await hooks.audit("ERP_RESTORE_COMPLETED", id, "SUCCESS");
        await env.DB.batch([
          env.DB.prepare("DELETE FROM erp_restore_rows WHERE job_id=?").bind(id),
          env.DB.prepare("UPDATE erp_restore_jobs SET phase='COMPLETE',updated_at=CURRENT_TIMESTAMP WHERE id=? AND phase='APPLIED'").bind(id),
          audit,
        ]);
      }
    }
  } catch (error) {
    // A committed database replacement must be verified before releasing the gate.
    // A pending atomic write can be retried without replaying any partial data changes.
    if (job.phase === "APPLY" || job.phase === "APPLIED") {
      const current = await getJob(env.DB, id);
      if (current.phase !== job.phase) return restoreState(current);
      await (await hooks.audit("ERP_RESTORE_INTERRUPTED", id, "FAILURE")).run();
      throw new ApiError(503, "RESTORE_RETRY_REQUIRED", "The workspace remains in maintenance mode. Resume the restore to retry verification.");
    }
    if (!(error instanceof ApiError) || ["BACKUP_STEP_CONCURRENT", "BACKUP_ID_CONFLICT"].includes(error.code)) throw error;
    const changed = await saveCheckpoint(env.DB, job, "FAILED", {
      ...state, reason: error.message,
    });
    if (changed) await env.DB.batch([
      env.DB.prepare("DELETE FROM erp_restore_rows WHERE job_id=?").bind(id),
      await hooks.audit("ERP_RESTORE_FAILED", id, "FAILURE"),
    ]);
  }
  return restoreState(await getJob(env.DB, id));
}

export async function cancelUnappliedRestore(env: Env, id: string, actorId: string, hooks: Pick<Hooks, "audit">) {
  const job = await getJob(env.DB, id);
  if (job.actor_id !== actorId) throw new ApiError(403, "RESTORE_OWNER_REQUIRED", "Only the Super Admin who started this restore can cancel it.");
  const cancelled = { ...JSON.parse(job.checkpoint) as Checkpoint, reason: "Restore cancelled before replacing workspace data." };
  const result = await env.DB.prepare(`UPDATE erp_restore_jobs SET phase='FAILED',checkpoint=?,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND phase NOT IN ('APPLIED','COMPLETE','FAILED')`).bind(JSON.stringify(cancelled), id).run();
  if (!result.meta.changes) throw new ApiError(409, "RESTORE_CANNOT_CANCEL", "Resume verification if the database has already been restored.");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM erp_restore_rows WHERE job_id=?").bind(id),
    await hooks.audit("ERP_RESTORE_CANCELLED", id, "SUCCESS"),
  ]);
  return restoreState(await getJob(env.DB, id));
}
