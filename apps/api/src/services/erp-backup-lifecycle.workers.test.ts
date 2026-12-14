import { env } from "cloudflare:test";
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import restoreMigration from "../../../../packages/database/migrations/0109_erp_backup_restore.sql?raw";
import lifecycleMigration from "../../../../packages/database/migrations/0110_erp_backup_lifecycle.sql?raw";
import { ApiError } from "../lib/http";
import { backupRoutes } from "../routes/backups";
import type { AppBindings, Env } from "../types";
import { deleteBackup, holdBackup, readBackupSettings, runBackupLifecycle, saveBackupSettings, scheduledBackupSlot } from "./erp-backup-lifecycle.service";

const bindings = env as unknown as Env;
const db = bindings.DB;
const bucket = bindings.BACKUPS!;
const context = { env: bindings, req: { header: () => undefined } };
const now = new Date("2026-12-06T20:30:00Z");
const old = "2025-01-01T00:00:00Z";
const superAdmin = "super";

async function setup() {
  await db.batch([
    db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL)"),
    db.prepare("INSERT INTO d1_migrations VALUES (1, '0110_erp_backup_lifecycle.sql')"),
    db.prepare("CREATE TABLE erp_backup_source_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)"),
    db.prepare("INSERT INTO erp_backup_source_revision VALUES (1, 0)"),
    db.prepare("CREATE TABLE users (id TEXT PRIMARY KEY)"),
    db.prepare("INSERT INTO users VALUES ('super')"),
    db.prepare(`CREATE TABLE security_audit_logs (id TEXT PRIMARY KEY, actor_id TEXT REFERENCES users(id),
      action TEXT, target_type TEXT, target_id TEXT, outcome TEXT, ip_hash TEXT, context_json TEXT)`),
    db.prepare(`CREATE TABLE system_backups (id TEXT PRIMARY KEY, operation_id TEXT, created_at TEXT, backup_size_bytes INTEGER,
      r2_key TEXT, table_counts TEXT, status TEXT, created_by TEXT)`),
    ...["users", "security_audit_logs"].flatMap(table => ["insert", "update", "delete"].map(op =>
      db.prepare(`CREATE TRIGGER erp_backup_${op}_${table} AFTER ${op.toUpperCase()} ON ${table}
        BEGIN UPDATE erp_backup_source_revision SET revision = revision + 1 WHERE id=1; END`))),
    ...restoreMigration.split(/;\s*(?=CREATE|$)/).filter(sql => sql.trim()).map(sql => db.prepare(sql)),
    ...lifecycleMigration.split("--> statement-breakpoint").map(sql => db.prepare(sql)),
  ]);
}

async function fakeBackup(type = "MANUAL", state = "VERIFIED", createdAt = old, keys = 1) {
  const id = crypto.randomUUID();
  const prefix = `recovery-v1/${id}/`;
  const key = `${prefix}0`;
  await db.prepare("INSERT INTO system_backups VALUES (?,?,?,1,?,?,?,?)")
    .bind(id, id, createdAt, key, JSON.stringify({ type, manifestSha256: "fixture" }), state, superAdmin).run();
  for (let i = 0; i < keys; i++) await bucket.put(`${prefix}${i}`, "fixture");
  return id;
}

async function status(id: string) {
  return db.prepare("SELECT status FROM system_backups WHERE id=?").bind(id).first<string>("status");
}

describe("ERP backup lifecycle", () => {
  beforeAll(setup);
  beforeEach(async () => {
    const tables = ["erp_restore_jobs", "erp_restore_requests", "erp_backup_lifecycle_leases", "erp_backup_lifecycle_slots",
      "erp_backup_lifecycle_deletions", "erp_backup_lifecycle_settings", "system_backups", "security_audit_logs"];
    await db.batch(tables.map(table => db.prepare(`DELETE FROM ${table}`)));
    const objects = (await bucket.list()).objects.map(object => object.key);
    if (objects.length) await bucket.delete(objects);
  });

  it("uses local time, including a DST repeated hour, and the configured weekdays and month boundaries", () => {
    const settings = { frequency: "WEEKLY", time: "02:00", timeZone: "Asia/Kolkata" } as const;
    expect(scheduledBackupSlot(settings, new Date("2026-12-06T20:29:00Z"))).toBeNull();
    expect(scheduledBackupSlot(settings, now)).toBe("2026-12-07");
    expect(scheduledBackupSlot({ ...settings, frequency: "MONTHLY" }, now)).toBeNull();
    expect(scheduledBackupSlot({ ...settings, frequency: "MONTHLY" }, new Date("2026-11-30T20:30:00Z"))).toBe("2026-12-01");
    const us = { frequency: "DAILY", time: "01:30", timeZone: "America/New_York" } as const;
    expect(scheduledBackupSlot(us, new Date("2026-11-01T05:35:00Z"))).toBe(scheduledBackupSlot(us, new Date("2026-11-01T06:35:00Z")));
  });

  it("starts disabled, deduplicates concurrent ticks, resumes expired leases and records verified and failed attempts", async () => {
      const defaults = await readBackupSettings(db);
    expect(defaults).toEqual({ enabled: false, frequency: "DAILY", time: "02:00", timeZone: "Asia/Kolkata", retentionDays: 30 });
    await runBackupLifecycle(bindings, now);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM system_backups").first("count")).toBe(0);
    await saveBackupSettings(context, { ...defaults, enabled: true }, superAdmin);
    await Promise.all([runBackupLifecycle(bindings, now), runBackupLifecycle(bindings, now)]);
    const id = (await db.prepare("SELECT backup_id FROM erp_backup_lifecycle_slots").first<string>("backup_id"))!;
    expect(await status(id)).toBe("IN_PROGRESS");
    await db.prepare("UPDATE erp_backup_lifecycle_slots SET lease_id='interrupted',lease_until=0").run();
    for (let i = 0; i < 12 && await status(id) === "IN_PROGRESS"; i++) await runBackupLifecycle(bindings, now);
    expect(await status(id)).toBe("VERIFIED");
    expect(await db.prepare("SELECT COUNT(*) AS count FROM erp_backup_lifecycle_slots").first("count")).toBe(1);
    expect(await db.prepare("SELECT action FROM security_audit_logs WHERE target_id=?").bind(id).first("action")).toBe("ERP_BACKUP_VERIFIED");
    const next = new Date("2026-12-07T20:30:00Z");
    await runBackupLifecycle({ ...bindings, BACKUPS: undefined }, next);
    await runBackupLifecycle(bindings, next);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM system_backups WHERE status='FAILED'").first("count")).toBe(1);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM security_audit_logs WHERE action='ERP_BACKUP_FAILED'").first("count")).toBe(1);
  });

  it("cleans expired eligible backups and protects pre-operation backups and active jobs", async () => {
      const expired = await fakeBackup("AUTOMATIC");
    const protectedIds = await Promise.all(["PRE_RESTORE", "PRE_RESET", "PRE_UPDATE"].map(type => fakeBackup(type)));
    const active = await fakeBackup("MANUAL", "IN_PROGRESS");
    const fresh = await fakeBackup("MANUAL", "VERIFIED", now.toISOString());
    await runBackupLifecycle(bindings, now);
    expect(await status(expired)).toBe("DELETED");
    expect((await bucket.list({ prefix: `recovery-v1/${expired}/` })).objects).toHaveLength(0);
    expect(await Promise.all(protectedIds.map(status))).toEqual(["VERIFIED", "VERIFIED", "VERIFIED"]);
    expect(await status(active)).toBe("IN_PROGRESS");
    expect(await status(fresh)).toBe("VERIFIED");
    await expect(deleteBackup(context, active, superAdmin)).rejects.toMatchObject({ code: "BACKUP_DELETION_PROTECTED" });
  });

  it("resumes paginated cleanup, audits once and refuses deletion during download or restore and of the last verified backup", async () => {
      const source = await fakeBackup("PRE_RESET");
    const dependency = await fakeBackup("PRE_RESTORE");
    const large = await fakeBackup("MANUAL", "VERIFIED", old, 101);
    const hold = await holdBackup(db, large, "download");
    await expect(deleteBackup(context, large, superAdmin)).rejects.toMatchObject({ code: "BACKUP_DELETION_PROTECTED" });
    await hold?.release();
    await db.prepare("INSERT INTO erp_restore_jobs(id,backup_id,actor_id,phase,checkpoint) VALUES ('restore',?,'super','ROWS',?)")
      .bind(source, JSON.stringify({ preBackupId: dependency })).run();
    for (const id of [source, dependency]) {
      await expect(deleteBackup(context, id, superAdmin)).rejects.toMatchObject({ code: "BACKUP_DELETION_PROTECTED" });
    }
    expect(await deleteBackup(context, large, superAdmin)).toBe(false);
    expect(await status(large)).toBe("DELETING");
    expect((await bucket.list({ prefix: `recovery-v1/${large}/` })).objects).toHaveLength(1);
    await db.prepare("UPDATE erp_restore_jobs SET phase='COMPLETE' WHERE id='restore'").run();
    await runBackupLifecycle(bindings, now);
    expect(await status(large)).toBe("DELETED");
    expect(await deleteBackup(context, large, superAdmin)).toBe(true);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM security_audit_logs WHERE target_id=?").bind(large).first("count")).toBe(1);
    const results = await Promise.allSettled([deleteBackup(context, dependency, superAdmin), deleteBackup(context, source, superAdmin)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM system_backups WHERE status='VERIFIED'").first("count")).toBe(1);
    await expect(db.prepare("INSERT INTO erp_restore_jobs(id,backup_id,actor_id,phase,checkpoint) VALUES ('race',?,'super','DRAINING','{}')")
      .bind(large).run()).rejects.toThrow("ERP_BACKUP_SOURCE_UNAVAILABLE");
  });

  it("keeps an interrupted storage deletion pending and retries it on the next tick", async () => {
    const id = await fakeBackup("MANUAL", "FAILED");
    const failedBucket = {
      list: bucket.list.bind(bucket),
      async delete() { throw new Error("Simulated R2 outage"); },
    } as unknown as R2Bucket;
    await expect(deleteBackup({ ...context, env: { ...bindings, BACKUPS: failedBucket } }, id, superAdmin))
      .rejects.toMatchObject({ code: "BACKUP_CLEANUP_INTERRUPTED" });
    expect(await status(id)).toBe("DELETING");
    expect((await bucket.list({ prefix: `recovery-v1/${id}/` })).objects).toHaveLength(1);
    await runBackupLifecycle(bindings, now);
    expect(await status(id)).toBe("DELETED");
    expect((await bucket.list({ prefix: `recovery-v1/${id}/` })).objects).toHaveLength(0);
    expect((await db.prepare("SELECT action FROM security_audit_logs WHERE target_id=? ORDER BY rowid").bind(id).all()).results)
      .toEqual([{ action: "ERP_BACKUP_DELETION_INTERRUPTED" }, { action: "ERP_BACKUP_DELETED" }]);
  });

  it("denies settings and deletion access to ordinary admins, employees and clients", async () => {
      const id = await fakeBackup();
    const app = new Hono<AppBindings>();
    app.use("*", async (request, next) => {
      const role = request.req.header("Test-Role") as AppBindings["Variables"]["user"]["role"];
      request.set("user", { id: superAdmin, role, email: "", displayName: "", permissions: [], modules: [],
        department: null, mustChangePassword: false, employeeId: null, employeeCode: null, clientId: null });
      await next();
    });
    app.onError((error, request) => request.json({ error: error.message }, error instanceof ApiError ? 403 : 500));
    app.route("/backups", backupRoutes);
    for (const role of ["ADMIN", "EMPLOYEE", "CLIENT"]) {
      const headers = { "Test-Role": role, "Content-Type": "application/json" };
      for (const [url, method] of [["settings", "GET"], ["settings", "PUT"], [`${id}/delete`, "POST"]]) {
        const response = await app.request(`/backups/${url}`, { method, headers, body: method === "PUT" ? "{}" : undefined }, bindings);
        expect(response.status).toBe(403);
      }
    }
    expect((await app.request("/backups/settings", { headers: { "Test-Role": "SUPER_ADMIN" } }, bindings)).status).toBe(200);
    expect(await status(id)).toBe("VERIFIED");
  });
});
