import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256 } from "../lib/crypto";
import type { Env } from "../types";
import { advanceBackup, backupTypes, startBackup } from "./erp-backup.service";

const bindings = env as unknown as Env;

async function seed() {
  await bindings.DB.batch([
    bindings.DB.prepare("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL)"),
    bindings.DB.prepare("INSERT OR IGNORE INTO d1_migrations VALUES (1, '0107_fixture.sql')"),
    bindings.DB.prepare("CREATE TABLE IF NOT EXISTS file_fixture (id INTEGER PRIMARY KEY, receipt_r2_key TEXT, exact_integer INTEGER)"),
    bindings.DB.prepare("DELETE FROM file_fixture"),
    bindings.DB.prepare("CREATE TABLE IF NOT EXISTS sessions (id TEXT)"),
    bindings.DB.prepare("CREATE TABLE IF NOT EXISTS erp_backup_source_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)"),
    bindings.DB.prepare("INSERT OR IGNORE INTO erp_backup_source_revision VALUES (1, 0)"),
    ...["insert", "update", "delete"].map(op => bindings.DB.prepare(`CREATE TRIGGER IF NOT EXISTS erp_backup_${op}_file_fixture
      AFTER ${op.toUpperCase()} ON file_fixture BEGIN UPDATE erp_backup_source_revision SET revision = revision + 1 WHERE id=1; END`)),

  ]);
}

async function reachPhase(id: string, phase?: string) {
  for (let i = 0; i < 30; i++) {
    const job = await advanceBackup(bindings, id);
    if (job.phase === phase || job.phase === "READY" || job.phase === "FAILED") return job;
  }
  throw new Error("Backup did not complete");
}

describe("private ERP backup", () => {
  it("resumes bounded steps and verifies database rows, schema and multipart attachment bytes", async () => {
    await seed();
    const source = new Uint8Array(4 * 1024 * 1024 + 23).fill(39);
    await bindings.DOCUMENTS.put("private/receipt", source, { httpMetadata: { contentType: "application/pdf" } });
    await bindings.DB.batch(Array.from({ length: 110 }, (_, index) => bindings.DB.prepare(
      "INSERT INTO file_fixture VALUES (?, ?, 9007199254740993)"
    ).bind(index, index ? null : "private/receipt")));
    const job = await startBackup(bindings, "PRE_UPDATE", "super");
    const result = await reachPhase(job.id);
    expect(result.phase, result.failure).toBe("READY");
    expect(result.schemaVersion).toBe("0107_fixture.sql");
    expect(result.tables.find(table => table.name === "file_fixture")?.rows).toBe(110);
    expect(result.tables.find(table => table.name === "file_fixture")?.parts).toHaveLength(2);
    expect(result.tables.some(table => table.name === "sessions")).toBe(false);
    const data = await bindings.BACKUPS!.get(result.tables.find(table => table.name === "file_fixture")!.parts[0]!.key);
    expect(await data!.text()).toContain('"9007199254740993"');
    const file = result.files["private/receipt"]!;
    expect(file.parts.map(part => part.bytes)).toEqual([4 * 1024 * 1024, 23]);
    for (const part of file.parts) {
      const object = await bindings.BACKUPS!.get(part.key);
      expect(await sha256(await object!.arrayBuffer())).toBe(part.sha256);
    }
    const manifest = await bindings.BACKUPS!.get(result.manifest!.key);
    expect(await sha256(await manifest!.arrayBuffer())).toBe(result.manifest!.sha256);
    expect(await bindings.DOCUMENTS.head(result.manifest!.key)).toBeNull();
  });

  it("rejects missing source files and a changed database without publishing a manifest", async () => {
    await seed();
    await bindings.DB.prepare("INSERT INTO file_fixture VALUES (1, 'missing/file', 0)").run();
    const missing = await startBackup(bindings, "MANUAL", "super");
    expect(await reachPhase(missing.id)).toMatchObject({ phase: "FAILED", failureCode: "BACKUP_ATTACHMENT_MISSING" });
    const changed = await startBackup(bindings, "PRE_RESET", "super");
    await bindings.DB.prepare("UPDATE file_fixture SET exact_integer=2").run();
    expect(await reachPhase(changed.id)).toMatchObject({ phase: "FAILED", failureCode: "BACKUP_SOURCE_CHANGED" });
    expect(await bindings.BACKUPS!.list({ prefix: `recovery-v1/${changed.id}/manifest.json` })).toMatchObject({ objects: [] });
  });

  it("rejects changed attachment versions and rechecks written data before verification", async () => {
    await seed();
    await bindings.DB.prepare("INSERT INTO file_fixture VALUES (1, 'private/source', 0)").run();
    await bindings.DOCUMENTS.put("private/source", "first");
    const changed = await startBackup(bindings, "PRE_RESTORE", "super");
    expect((await reachPhase(changed.id, "VERIFY_SOURCE")).phase).toBe("VERIFY_SOURCE");
    await bindings.DOCUMENTS.put("private/source", "second");
    expect(await reachPhase(changed.id)).toMatchObject({ phase: "FAILED", failureCode: "BACKUP_ATTACHMENT_CHANGED" });

    const corrupt = await startBackup(bindings, "AUTOMATIC", "super");
    const staged = await reachPhase(corrupt.id, "VERIFY_ARTIFACTS");
    expect(staged.phase).toBe("VERIFY_ARTIFACTS");
    const part = staged.files["private/source"]!.parts[0]!;
    await bindings.BACKUPS!.put(part.key, "broken");
    expect(await reachPhase(corrupt.id)).toMatchObject({ phase: "FAILED", failureCode: "BACKUP_CHECKSUM_FAILED" });
  });

  it("accepts every backup type and requires a separate binding", async () => {
    await seed();
    for (const type of backupTypes) expect((await startBackup(bindings, type, "super")).type).toBe(type);
    await expect(startBackup({ ...bindings, BACKUPS: bindings.DOCUMENTS }, "MANUAL", "super"))
      .rejects.toMatchObject({ code: "BACKUP_STORAGE_UNAVAILABLE" });
  });
});
