import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../lib/crypto";
import { ApiError } from "../lib/http";
import { resetRoutes } from "../routes/erp-reset";
import type { AppBindings, Env } from "../types";
import { inWorkspaceRequest } from "./erp-maintenance.service";
import { PLAN_TOKENS } from "./plan-validator.service";
import { activeReset, advanceReset, startReset } from "./erp-reset.service";
import { RESET_DEFAULT_TABLES, VERIFIED_OPERATIONAL_TABLES } from "./erp-reset-registry";

const bindings = env as unknown as Env & { RESET_FIXTURE_MIGRATIONS: D1Migration[] };
const db = bindings.DB;
const documents = bindings.DOCUMENTS;
const backups = bindings.BACKUPS;
const context = { env: bindings, req: { header: () => undefined } };
const password = "Local-only-Reset-Password!";
const body = () => ({ requestId: crypto.randomUUID(), confirmationText: "RESET ERP DATA", password });
const photo = "gallery/fixture.png";
const receipt = "receipts/fixture.pdf";
const branding = "branding/fixture.png";
const apk = "releases/mobile/g2c-construction-latest.apk";
const versionedApk = "releases/mobile/g2c-construction-v12.apk";
const stagedManifest = "releases/mobile/staging-v13.json";

function app(role: AppBindings["Variables"]["user"]["role"], environment = "development") {
  const app = new Hono<AppBindings>();
  app.use("*", async (request, next) => {
    request.set("user", { id: role === "SUPER_ADMIN" ? "super" : "admin", role, email: "", displayName: "",
      employeeId: null, employeeCode: null, clientId: null, department: null, mustChangePassword: false,
      permissions: [], modules: [] });
    await next();
  });
  app.onError((error, request) => {
    if (!(error instanceof ApiError)) throw error;
    return request.json({ code: error.code }, error.status);
  });
  app.route("/reset-data", resetRoutes);
  return {
    reset(input: object) {
      return app.request("/reset-data", { method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" } },
        { ...bindings, ENVIRONMENT: environment, ERP_RESET_WORKFLOW: undefined });
    },
    active() { return app.request("/reset-data/active", undefined, bindings); },
  };
}

async function fixture() {
  await applyD1Migrations(db, bindings.RESET_FIXTURE_MIGRATIONS);
  const hashed = await hashPassword(password);
  await db.batch([
    db.prepare(`INSERT INTO users (id,email,password_hash,role,display_name,must_change_password) VALUES
      ('super','super@example.invalid',?,'SUPER_ADMIN','Super',0),
      ('owner','owner@example.invalid',?,'OWNER','Owner',0),
      ('admin','admin@example.invalid',?,'ADMIN','Admin',0),
      ('employee','employee@example.invalid',?,'EMPLOYEE','Employee',0),
      ('client','client@example.invalid',?,'CLIENT','Client',0)`).bind(hashed, hashed, hashed, hashed, hashed),
    db.prepare('INSERT INTO "Plan"(plan_token) VALUES (?)').bind(PLAN_TOKENS.BUSINESS),
    db.prepare(`INSERT INTO employees (id,employee_code,user_id,full_name,email,contact_number,designation,joining_date)
      VALUES ('employee-admin','EMP-ADM','admin','Admin','admin@example.invalid','9000000005','Manager','2026-01-01')`),
    db.prepare("INSERT INTO departments(id,name,code) VALUES ('fixture','Custom','CUSTOM')"),
    db.prepare("UPDATE users SET department_id='fixture' WHERE id='admin'"),
    db.prepare(`INSERT INTO projects(id,project_code,name,project_type,address,agreed_value_paise,created_by)
      VALUES ('project','X-100','Fixture Project','RESIDENTIAL','Site address',100000,'super')`),
    db.prepare(`INSERT INTO project_stages(id,project_id,name_snapshot,sequence) VALUES ('stage','project','Stage',1)`),
    db.prepare(`INSERT INTO stage_progress_photos(id,project_id,project_stage_id,r2_key,file_name,content_type,size_bytes,checksum,uploaded_by)
      VALUES ('photo','project','stage',?,'photo.png','image/png',5,'fixture','super')`).bind(photo),
    db.prepare(`INSERT INTO expenses(id,project_id,category,description,amount_paise,payment_status,expense_date,created_by,receipt_r2_key)
      VALUES ('expense','project','MATERIAL','Fixture purchase',2000,'PAID','2026-12-06','super',?)`).bind(receipt),
    db.prepare(`INSERT INTO system_settings(key,value,updated_by) VALUES ('company_branding',?,'super')`)
      .bind(JSON.stringify({ companyName: "Fixture Company", logoKey: branding, hasCustomLogo: true })),
    db.prepare("UPDATE financial_accounts SET available_paise=8000 WHERE id='company-funds'"),
    db.prepare(`INSERT INTO ledger_entries (id,account_id,transaction_type,direction,amount_paise,reference_type,reference_id,description,created_by)
      VALUES ('credit','company-funds','COMPANY_WALLET_FUNDING','CREDIT',10000,'COMPANY_WALLET_FUNDING','funding','Fixture credit','super'),
      ('debit','company-funds','SITE_EXPENSE','DEBIT',2000,'EXPENSE','expense','Fixture expense','super')`),
    db.prepare(`INSERT INTO erp_backup_lifecycle_settings (id,enabled,frequency,backup_time,time_zone,retention_days,actor_id)
      VALUES (1,0,'WEEKLY','03:45','Asia/Kolkata',7,'super')`),
    db.prepare(`INSERT INTO system_backups (id,operation_id,backup_size_bytes,r2_key,table_counts,status,created_by)
      VALUES ('existing-backup','existing-operation',12,'backups/existing.json','{}','COMPLETED','super')`),
    db.prepare(`INSERT INTO security_audit_logs (id,actor_id,action,target_type,outcome,context_json)
      VALUES ('history','employee','EXISTING_ACTION','USER','SUCCESS','[1,2]')`),
    db.prepare(`INSERT INTO activity_logs (id,project_id,actor_id,action_type,target_type,target_id)
      VALUES ('activity','project','super','FIXTURE','PROJECT','project')`),
    db.prepare("INSERT INTO task_activity_logs (id,task_id,action,actor_id,actor_name) VALUES ('log','task','FIXTURE','super','Super')"),
  ]);
  await documents.put(receipt, "receipt");
  await documents.put(branding, "logo");
  await documents.put(apk, "system asset");
  await documents.put(versionedApk, "approved system asset");
  await documents.put(stagedManifest, "staged release manifest");
  await documents.put("orphan/upload.bin", "unlinked operational object");
  await backups?.put("backups/existing.json", "existing recovery backup");
}

async function advanceToStop(id: string) {
  for (let i = 0; i < 160; i++) {
    const state = await advanceReset(context, id, "super");
    if (state.reason || state.phase === "FAILED" || state.phase === "COMPLETE") return state;
  }
  throw new Error("Reset did not complete");
}

async function businessCounts() {
  const classified = [...new Set([...RESET_DEFAULT_TABLES, ...VERIFIED_OPERATIONAL_TABLES])].sort();
  const existing = new Set((await db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all<{ name: string }>()).results.map(row => row.name));
  const tables = classified.filter(table => existing.has(table));
  const counts = Object.fromEntries(await Promise.all(tables.map(async table => [
    table,
    Number((await db.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).first<{ count: number }>("count")) ?? 0),
  ])));
  return counts as Record<string, number>;
}

describe("Safe ERP reset without reset-specific backup", () => {
  beforeAll(fixture, 30_000);

  it("requires authorization and confirms no reset backup exists", async () => {
    for (const role of ["ADMIN", "EMPLOYEE", "CLIENT"] as const) {
      expect((await app(role).active()).status).toBe(403);
      expect((await app(role).reset(body())).status).toBe(403);
    }
    expect((await app("SUPER_ADMIN").reset({ ...body(), password: "wrong" })).status).toBe(401);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM system_backups").first("count")).toBe(1);
  });

  it("blocks safely while a legitimate request is active and cleans expired leases", async () => {
    let releaseRequest!: () => void;
    let requestStarted!: () => void;
    const waiting = new Promise<void>(resolve => { releaseRequest = resolve; });
    const entered = new Promise<void>(resolve => { requestStarted = resolve; });
    const ordinaryRequest = inWorkspaceRequest(db, async () => { requestStarted(); await waiting; });
    await entered;
    const started = await startReset(context, "super", crypto.randomUUID());
    await db.prepare("INSERT INTO erp_restore_requests(id,expires_at) VALUES ('expired-request',?)").bind(Date.now() - 1).run();
    expect((await advanceReset(context, started.id, "super")).phase).toBe("DRAINING");
    expect(await db.prepare("SELECT 1 FROM erp_restore_requests WHERE id='expired-request'").first()).toBeNull();
    releaseRequest();
    await ordinaryRequest;
    expect((await advanceReset(context, started.id, "super")).phase).toBe("DATABASE");
    await db.prepare("UPDATE erp_reset_jobs SET phase='FAILED',checkpoint=? WHERE id=?")
      .bind(JSON.stringify({ reason: "fixture complete" }), started.id).run();
  }, 30_000);

  it("fails bounded drain without deleting a non-expired lease", async () => {
    const started = await startReset(context, "super", crypto.randomUUID());
    const startedAt = Date.now() - 6 * 60_000;
    try {
      await db.batch([
        db.prepare("UPDATE erp_reset_jobs SET checkpoint=? WHERE id=?")
          .bind(JSON.stringify({ drainStartedAt: startedAt }), started.id),
        db.prepare("INSERT INTO erp_restore_requests(id,expires_at) VALUES ('stale-but-not-expired',?)")
          .bind(Date.now() + 60_000),
      ]);
      const failed = await advanceReset(context, started.id, "super");
      expect(failed.phase).toBe("FAILED");
      expect(failed.reason).toContain("1 active workspace request lease");
      expect(await db.prepare("SELECT 1 FROM erp_restore_requests WHERE id='stale-but-not-expired'").first()).not.toBeNull();
    } finally {
      await db.prepare("DELETE FROM erp_restore_requests WHERE id='stale-but-not-expired'").run();
    }
  }, 30_000);

  it("executes all five reset stages, preserves backups and only the initiating Super Admin, and resumes after an interrupted file step", async () => {
    const beforeCounts = await businessCounts();
    const started = await startReset(context, "super", crypto.randomUUID());
    expect((await advanceReset(context, started.id, "super")).phase).toBe("DATABASE");
    const database = await advanceReset(context, started.id, "super");
    expect(database.phase).toBe("FILES");
    const broken = { list: documents.list.bind(documents), head: documents.head.bind(documents), async delete() { throw new Error("Simulated R2 outage"); } } as unknown as R2Bucket;
    const interrupted = await advanceReset({ ...context, env: { ...bindings, DOCUMENTS: broken } }, started.id, "super");
    expect(interrupted).toMatchObject({ phase: "FILES", reason: expect.stringContaining("Resume") });
    const executionStartedAt = performance.now();
    expect((await advanceToStop(started.id)).phase).toBe("COMPLETE");
    console.info(`[reset-test] five-stage execution: ${(performance.now() - executionStartedAt).toFixed(1)} ms`);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM system_backups").first("count")).toBe(1);
    expect(await backups?.head("backups/existing.json")).not.toBeNull();
    expect(await db.prepare('SELECT plan_token FROM "Plan"').first("plan_token")).toBe(PLAN_TOKENS.BUSINESS);
    expect((await documents.list()).objects.map(object => object.key).sort()).toEqual([apk, stagedManifest, versionedApk].sort());
    expect(await db.prepare("SELECT id,role FROM users ORDER BY id").all()).toMatchObject({ results: [
      { id: "super", role: "SUPER_ADMIN" },
    ] });
    expect(await db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").first("count")).toBe(0);
    const afterCounts = await businessCounts();
    expect(Object.values(afterCounts).every(count => count === 0)).toBe(true);
    console.info(`[reset-test] business counts before=${JSON.stringify(beforeCounts)} after=${JSON.stringify(afterCounts)} restart=${JSON.stringify(await businessCounts())}`);
    expect(await db.prepare("SELECT backup_time FROM erp_backup_lifecycle_settings").first("backup_time")).toBe("03:45");
    expect(await db.prepare("SELECT actor_id,context_json FROM security_audit_logs WHERE id='history'").first())
      .toMatchObject({ actor_id: null, context_json: '{"preResetContext":"[1,2]","preResetActorId":"employee"}' });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  }, 30_000);
});
