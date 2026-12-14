import { isOperationalDocument } from "./erp-document-storage";
import { sha256 } from "../lib/crypto";
import { ApiError } from "../lib/http";
import type { Env } from "../types";
import type { BackupProgress, BackupRecord, BackupType } from "@tavattam/shared";
export { backupTypes } from "@tavattam/shared";

const rowsPerPage = 64;
const rowPageBytes = 1024 * 1024;
const filePartBytes = 4 * 1024 * 1024;
const maxManifestBytes = 8 * 1024 * 1024;
export const excludedBackupTables = ["d1_migrations", "sessions", "password_reset_tokens", "system_backups", "erp_backup_source_revision", "erp_restore_jobs", "erp_restore_requests", "erp_restore_rows", "erp_restore_guard", "_cf_KV", "_cf_METADATA"];
export const planChangeInfrastructurePrefix = "erp_plan_change_";
export const resetInfrastructurePrefix = "erp_reset_";
export const backupLifecyclePrefix = "erp_backup_lifecycle_";
export const backupSchemaSql = "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name";
const migrationSql = "SELECT name FROM d1_migrations ORDER BY id";
const revisionSql = "SELECT CAST(revision AS TEXT) AS revision FROM erp_backup_source_revision WHERE id=1";
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const progressKey = (id: string) => `recovery-v1/${id}/progress.json`;
const manifestKey = (id: string) => `recovery-v1/${id}/manifest.json`;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export type BackupArtifact = { key: string; bytes: number; sha256: string };
export type BackupSchemaObject = { type: string; name: string; tbl_name: string; sql: string };
type Table = { name: string; columns: string[]; rows: number; parts: BackupArtifact[] };
export type BackupFile = {
  sourceKey: string; version?: string; size?: number; httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>; parts: BackupArtifact[];
};
type Progress = {
  id: string; type: BackupType; actorId: string; createdAt: string; environment: string; revision: string;
  schemaVersion: string; migrations: string[]; schema: BackupSchemaObject[]; tables: Table[];
  files: Record<string, BackupFile>; cursor: { table: number; rowid: string | null; file: number; offset: number };
  phase: "DATABASE" | "FILES" | "VERIFY_SOURCE" | "VERIFY_ARTIFACTS" | "READY" | "FAILED";
  inventory?: { after?: string; complete?: boolean }; emptyTables?: string[]; failure?: string; failureCode?: string; manifest?: BackupArtifact; recoveryAt?: string; completedAt?: string;
};

export function hasPrivateBackupStorage(env: Env) {
  return Boolean(env.BACKUPS && env.DOCUMENTS && env.BACKUPS !== env.DOCUMENTS);
}

export function privateBackupStorage(env: Env) {
  if (!hasPrivateBackupStorage(env)) {
    throw new ApiError(503, "BACKUP_STORAGE_UNAVAILABLE", "Dedicated private backup storage is unavailable.");
  }
  return env.BACKUPS!;
}

export async function readBackupProgress(env: Env, id: string) {
  const object = await privateBackupStorage(env).get(progressKey(id));
  if (!object) throw new ApiError(404, "BACKUP_NOT_FOUND", "Backup progress could not be found.");
  return { job: await object.json<Progress>(), etag: object.etag };
}

export function backupRecord(job: Progress): BackupRecord {
  const files = Object.values(job.files);
  const sources = [...job.tables, ...files];
  const sizeBytes = sources.reduce((total, source) => total + source.parts.reduce((sum, part) => sum + part.bytes, 0), job.manifest?.bytes ?? 0);
  let progress: BackupProgress | undefined;
  switch (job.phase) {
    case "DATABASE": progress = { phase: job.phase, completed: job.cursor.table, total: job.tables.length }; break;
    case "FILES":
    case "VERIFY_SOURCE": progress = { phase: job.phase, completed: job.cursor.file, total: files.length }; break;
    case "VERIFY_ARTIFACTS": progress = {
      phase: job.phase,
      completed: sources.slice(0, job.cursor.table).reduce((sum, source) => sum + source.parts.length, job.cursor.offset),
      total: sources.reduce((sum, source) => sum + source.parts.length, 0),
    }; break;
  }
  return {
    id: job.id, type: job.type, status: job.phase === "READY" ? "VERIFIED" : job.phase === "FAILED" ? "FAILED" : "IN_PROGRESS",
    createdAt: job.createdAt, verifiedAt: job.completedAt ?? null, sizeBytes,
    recordCount: job.phase === "FAILED" ? null : job.tables.reduce((sum, table) => sum + table.rows, 0),
    attachmentCount: job.phase === "FAILED" ? null : files.length,
    schemaVersion: job.schemaVersion, reason: job.failure ?? null, progress,
  };
}

function requireRevision(actual: string | null | undefined, expected: string) {
  if (actual !== expected) {
    throw new ApiError(409, "BACKUP_SOURCE_CHANGED", "The database changed during backup. Start a new backup while the workspace is quiet.");
  }
}

async function storeVerified(bucket: R2Bucket, prefix: string, data: Uint8Array<ArrayBuffer>): Promise<BackupArtifact> {
  const checksum = await sha256(data.buffer);
  // Content-addressed keys keep concurrent retries from overwriting a different payload.
  const key = `${prefix}/${checksum.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
  await bucket.put(key, data, { sha256: Uint8Array.from(atob(checksum), char => char.charCodeAt(0)).buffer });
  const artifact = { key, bytes: data.length, sha256: checksum };
  await verifyArtifact(bucket, artifact);
  return artifact;
}

async function verifyArtifact(bucket: R2Bucket, artifact: BackupArtifact) {
  const check = await bucket.get(artifact.key);
  if (!check || check.size !== artifact.bytes || await sha256(await check.arrayBuffer()) !== artifact.sha256) {
    throw new ApiError(503, "BACKUP_CHECKSUM_FAILED", "A backup object failed checksum verification.");
  }
}

function boundedProgress(job: Progress) {
  const contents = encode(job);
  if (contents.length > maxManifestBytes) {
    throw new ApiError(422, "BACKUP_MANIFEST_LIMIT", "The backup index exceeds the supported size.");
  }
  return contents;
}

export async function startBackup(env: Env, type: BackupType, actorId: string, id: string = crypto.randomUUID()) {
  const bucket = privateBackupStorage(env);
  const db = env.DB;
  const revisionTable = await db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='erp_backup_source_revision'").first();
  if (!revisionTable) throw new ApiError(503, "BACKUP_MIGRATION_REQUIRED", "Apply the ERP backup revision migration before creating a backup.");
  const [schemaResult, migrationResult, revisionResult] = await db.batch<Record<string, unknown>>([
    db.prepare(backupSchemaSql),
    db.prepare(migrationSql),
    db.prepare(revisionSql),
  ]);
  const revision = revisionResult?.results[0]?.revision;
  if (!schemaResult?.success || !migrationResult?.success || typeof revision !== "string") {
    throw new ApiError(503, "BACKUP_SCHEMA_UNAVAILABLE", "Could not read the database schema and migration history.");
  }
  const schema = schemaResult.results as BackupSchemaObject[];
  const migrations = (migrationResult.results as { name: string }[]).map(row => row.name);
  const tables = schema.filter(row => row.type === "table" && !excludedBackupTables.includes(row.name) && !row.name.startsWith(backupLifecyclePrefix) && !row.name.startsWith(resetInfrastructurePrefix) && !row.name.startsWith(planChangeInfrastructurePrefix))
    .map(({ name }) => ({ name, columns: [], rows: 0, parts: [] }));
  const triggers = new Set(schema.filter(row => row.type === "trigger" && row.sql.includes("UPDATE erp_backup_source_revision"))
    .map(row => `${row.tbl_name}:${row.name}`));
  if (tables.some(table => ["insert", "update", "delete"].some(operation =>
    !triggers.has(`${table.name}:erp_backup_${operation}_${table.name}`)))) {
    throw new ApiError(503, "BACKUP_SCHEMA_UNTRACKED", "The database schema contains tables without backup revision tracking.");
  }
  if (await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").first()) {
    tables.push({ name: "sqlite_sequence", columns: [], rows: 0, parts: [] });
  }
  let emptyTables: string[] | undefined;
  if (type === "AUTOMATIC" || type === "PRE_RESET" || type === "PRE_UPDATE") {
    // Probe empty tables in a single D1 batch so small workspaces can complete
    // in a few cron runs. The revision check also covers skipped tables.
    const [source, ...counts] = await db.batch<{ revision: string; populated: number }>([
      db.prepare(revisionSql),
      ...tables.map(table => db.prepare(`SELECT EXISTS (SELECT 1 FROM ${identifier(table.name)}) AS populated`)),
    ]);
    requireRevision(source?.results[0]?.revision, revision);
    emptyTables = tables.filter((_, index) => counts[index]?.results[0]?.populated === 0).map(table => table.name);
  }
  const job: Progress = {
    id, type, actorId, createdAt: new Date().toISOString(), environment: env.ENVIRONMENT,
    revision, emptyTables, ...(type === "PRE_RESET" && { inventory: {} }), schemaVersion: migrations.at(-1) ?? "unversioned", migrations, schema, tables, files: Object.create(null),
    cursor: { table: 0, rowid: null, file: 0, offset: 0 }, phase: "DATABASE",
  };
  const saved = await bucket.put(progressKey(job.id), boundedProgress(job), { onlyIf: { etagDoesNotMatch: "*" } });
  if (!saved) throw new ApiError(409, "BACKUP_ID_CONFLICT", "Could not reserve the backup ID.");
  return job;
}

export type BackupValue = [string, string | number | null];
export type BackupRow = { rowid: string; values: BackupValue[] };

export function mapBackupFileReferences(table: string, columns: string[], values: BackupValue[], map: (key: string) => string) {
  const positions = new Map(columns.map((name, position) => [name, position]));
  const entry = (column: string) => values[positions.get(column) ?? -1];
  function mapKey(value: unknown) {
    return typeof value === "string" && value.trim() ? map(value) : value;
  }
  for (const column of columns) {
    if (column === "r2_key" || column.endsWith("_r2_key") || column === "aadhaar_photo_key") {
      const value = entry(column);
      if (value?.[0] === "text") value[1] = mapKey(value[1]) as string;
    }
  }
  const jsonColumn = table === "system_settings" && entry("key")?.[1] === "company_branding" ? "value" :
    table === "leave_requests" ? "policy_snapshot" : table === "employee_drafts" ? "documents" : undefined;
  const field = jsonColumn ? entry(jsonColumn) : undefined;
  if (field?.[0] !== "text") return;
  const data = JSON.parse(String(field[1]));
  if (!data) return;
  if (jsonColumn === "value") {
    const mapped = mapKey(data.logoKey);
    if (mapped !== data.logoKey) field[1] = JSON.stringify({ ...data, logoKey: mapped });
    return;
  }
  const attachments = jsonColumn === "policy_snapshot" ? data.attachments : data;
  if (!Array.isArray(attachments)) return;
  let changed = false;
  const mapped = attachments.map(item => {
    const key = mapKey(item?.key);
    if (key === item?.key) return item;
    changed = true;
    return { ...item, key };
  });
  if (changed) field[1] = JSON.stringify(jsonColumn === "policy_snapshot" ? { ...data, attachments: mapped } : mapped);
}

function rememberFile(job: Progress, key: string) {
  if (!Object.hasOwn(job.files, key)) {
    Object.defineProperty(job.files, key, { value: { sourceKey: key, parts: [] }, enumerable: true });
  }
}
function collectFiles(job: Progress, table: Table, values: BackupValue[]) {
  mapBackupFileReferences(table.name, table.columns, values, key => {
    rememberFile(job, key);
    return key;
  });
}

async function inventoryResetFiles(documents: R2Bucket, job: Progress) {
  const inventory = job.inventory!;
  const page = await documents.list({ limit: 100, startAfter: inventory.after });
  for (const object of page.objects) {
    if (isOperationalDocument(object.key)) rememberFile(job, object.key);
  }
  inventory.after = page.objects.at(-1)?.key;
  inventory.complete = !page.truncated;
}

async function captureDatabase(db: D1Database, bucket: R2Bucket, job: Progress) {
  while (job.tables[job.cursor.table] && job.emptyTables?.includes(job.tables[job.cursor.table]!.name)) {
    job.cursor.table++;
  }
  const table = job.tables[job.cursor.table];
  if (!table) {
    job.phase = "FILES";
    return;
  }
  if (!table.columns.length) {
    const columns = await db.prepare(`PRAGMA table_xinfo(${identifier(table.name)})`)
      .all<{ name: string; hidden: number }>();
    table.columns = columns.results.filter(column => column.hidden === 0).map(column => column.name);
  }
  const names = table.columns.map(column => `source.${identifier(column)}`);
  const expressions = names.map(value => {
    return `json_array(typeof(${value}), CASE typeof(${value}) WHEN 'integer' THEN CAST(${value} AS TEXT)
      WHEN 'blob' THEN hex(${value}) ELSE ${value} END)`;
  });
  // Use a conservative JSON expansion estimate before serializing the selected
  // rows, so large policy snapshots cannot multiply the size of a normal page.
  const estimate = names.map(value => `COALESCE(length(CAST(${value} AS BLOB)),0)`).join("+");
  const after = job.cursor.rowid;
  const name = identifier(table.name);
  const pageQuery = db.prepare(`WITH candidates AS (
    SELECT rowid AS rid, (6 * (${estimate}) + ${names.length * 32}) AS bytes
    FROM ${name} AS source ${after === null ? "" : "WHERE rowid > CAST(? AS INTEGER)"} ORDER BY rowid LIMIT ${rowsPerPage}
  ), page AS (
    SELECT rid, ROW_NUMBER() OVER (ORDER BY rid) AS position, SUM(bytes) OVER (ORDER BY rid) AS total
    FROM candidates
  )
  SELECT CAST(source.rowid AS TEXT) AS rid, json_array(${expressions.join(",")}) AS value
  FROM ${name} AS source JOIN page ON source.rowid = page.rid
  WHERE page.position = 1 OR page.total <= ${rowPageBytes} ORDER BY source.rowid`)
    .bind(...(after === null ? [] : [after]));
  const [page, revision] = await db.batch<{ rid: string; value: string; revision?: string }>([pageQuery, db.prepare(revisionSql)]);
  requireRevision(revision?.results[0]?.revision, job.revision);
  if (!page?.success) throw new ApiError(503, "BACKUP_DATABASE_READ_FAILED", "Could not read a database backup page.");
  const rows = page.results.map(({ rid, value }) => ({ rowid: rid, values: JSON.parse(value) as [string, string | number | null][] }));
  for (const row of rows) collectFiles(job, table, row.values);
  if (rows.length) {
    table.parts.push(await storeVerified(bucket, `recovery-v1/${job.id}/data/${job.cursor.table}`, encode(rows)));
    table.rows += rows.length;
  }
  if (!rows.length) {
    job.cursor.table++;
    job.cursor.rowid = null;
  } else {
    job.cursor.rowid = rows.at(-1)!.rowid;
  }
}

async function captureFile(documents: R2Bucket, bucket: R2Bucket, job: Progress, files: BackupFile[]) {
  const file = files[job.cursor.file];
  if (!file) {
    job.phase = "VERIFY_SOURCE";
    job.cursor.file = 0;
    job.recoveryAt = new Date().toISOString();
    return;
  }
  const source = await documents.head(file.sourceKey);
  if (!source) throw new ApiError(409, "BACKUP_ATTACHMENT_MISSING", "A referenced attachment is missing from private storage.");
  if (file.version && file.version !== source.version) throw sourceFileChanged();
  file.version = source.version;
  file.size = source.size;
  file.httpMetadata = source.httpMetadata;
  file.customMetadata = source.customMetadata;
  const offset = job.cursor.offset;
  const length = Math.min(filePartBytes, source.size - offset);
  const object = await documents.get(file.sourceKey, { onlyIf: { etagMatches: source.etag }, ...(length ? { range: { offset, length } } : {}) });
  if (!object || !("body" in object) || object.version !== source.version) throw sourceFileChanged();
  const data = new Uint8Array(await object.arrayBuffer());
  if (data.length !== length) throw sourceFileChanged();
  file.parts.push(await storeVerified(bucket, `recovery-v1/${job.id}/files/${job.cursor.file}/${offset}`, data));
  job.cursor.offset += length;
  if (job.cursor.offset === source.size) {
    job.cursor.file++;
    job.cursor.offset = 0;
  }
}

function sourceFileChanged() {
  return new ApiError(409, "BACKUP_ATTACHMENT_CHANGED", "An attachment changed during backup. Start a new backup while the workspace is quiet.");
}

async function finishManifest(bucket: R2Bucket, job: Progress, files: BackupFile[]) {
  const document = {
    formatVersion: 1, id: job.id, type: job.type, createdAt: job.createdAt, verifiedAt: new Date().toISOString(),
    environment: job.environment, createdBy: job.actorId,
    recoveryPoint: { databaseRevision: job.revision, capturedAt: job.recoveryAt },
    schemaVersion: job.schemaVersion, migrations: job.migrations, schema: job.schema, excludedDataTables: [...excludedBackupTables, ...job.schema.filter(row => row.type === "table" && (row.name.startsWith(backupLifecyclePrefix) || row.name.startsWith(resetInfrastructurePrefix) || row.name.startsWith(planChangeInfrastructurePrefix))).map(row => row.name)],
    tables: job.tables, files, recordCount: job.tables.reduce((sum, table) => sum + table.rows, 0),
  };
  const data = encode(document);
  if (data.length > maxManifestBytes) throw new ApiError(422, "BACKUP_MANIFEST_LIMIT", "The backup manifest exceeds the supported size.");
  job.manifest = await storeVerified(bucket, manifestKey(job.id), data);
  job.completedAt = document.verifiedAt;
  job.phase = "READY";
}

export async function advanceBackup(env: Env, id: string) {
  const bucket = privateBackupStorage(env);
  const { job, etag } = await readBackupProgress(env, id);
  if (job.phase === "READY" || job.phase === "FAILED") return job;
  const db = env.DB;
  const files = Object.values(job.files);
  try {
    if (job.phase !== "VERIFY_ARTIFACTS") requireRevision(await db.prepare(revisionSql).first<string>("revision"), job.revision);
    const startingPhase = job.phase;
    // Bound CPU, memory and storage subrequests per call. The caller can resume with the same ID.
    const stepLimit = startingPhase === "FILES" || startingPhase === "VERIFY_ARTIFACTS" ? 2 : 12;
    for (let step = 0; step < stepLimit; step++) {
      if (startingPhase === "DATABASE") await captureDatabase(db, bucket, job);
      else if (startingPhase === "FILES") {
        if (job.inventory && !job.inventory.complete) {
          await inventoryResetFiles(env.DOCUMENTS, job);
          break;
        }
        await captureFile(env.DOCUMENTS, bucket, job, files);
      }
      else if (startingPhase === "VERIFY_SOURCE") {
        const file = files[job.cursor.file++];
        if (!file) {
          // All file versions existed at the boundary between copying and rechecking.
          // The unchanged D1 revision brackets that boundary with the same database state.
          const [schema, revision, migrations] = await db.batch<Record<string, unknown>>([
            db.prepare(backupSchemaSql), db.prepare(revisionSql), db.prepare(migrationSql),
          ]);
          requireRevision(revision?.results[0]?.revision as string | undefined, job.revision);
          if (JSON.stringify(schema?.results) !== JSON.stringify(job.schema) ||
            JSON.stringify(migrations?.results.map(row => row.name)) !== JSON.stringify(job.migrations)) {
            throw new ApiError(409, "BACKUP_SCHEMA_CHANGED", "The schema changed during backup. Start a new backup.");
          }
          job.phase = "VERIFY_ARTIFACTS";
          job.cursor = { table: 0, rowid: null, file: 0, offset: 0 };
        } else if ((await env.DOCUMENTS.head(file.sourceKey))?.version !== file.version) throw sourceFileChanged();
      } else {
        const sources = [...job.tables, ...files];
        // Skip empty tables without spending a storage request for each one.
        while (sources[job.cursor.table] && !sources[job.cursor.table]!.parts[job.cursor.offset]) {
          job.cursor.table++;
          job.cursor.offset = 0;
        }
        const artifact = sources[job.cursor.table]?.parts[job.cursor.offset++];
        if (artifact) await verifyArtifact(bucket, artifact);
        else await finishManifest(bucket, job, files);
      }
      if (job.phase !== startingPhase) break;
    }
    boundedProgress(job);
  } catch (error) {
    job.phase = "FAILED";
    job.failure = error instanceof ApiError ? error.message : "Backup capture or verification failed.";
    job.failureCode = error instanceof ApiError ? error.code : "BACKUP_CAPTURE_FAILED";
  }
  // Publish progress only if it still refers to the version processed by this request.
  // On failure, keep the status small even if the index exceeded its hard limit.
  const next = job.phase === "FAILED" ? { ...job, schema: [], migrations: [], tables: [], files: {} } : job;
  const saved = await bucket.put(progressKey(id), boundedProgress(next), { onlyIf: { etagMatches: etag } });
  if (!saved) throw new ApiError(409, "BACKUP_STEP_CONCURRENT", "Another request advanced this backup. Retry with the same backup ID.");
  return next;
}
