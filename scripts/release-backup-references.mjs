import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const NON_APPLICATION_MEDIA_TABLES = new Set(["system_backups"]);

function normalizeD1Export(sql) {
  return sql
    .replace(/CREATE TABLE IF NOT EXISTS\s+sqlite_sequence\(name,seq\);\s*/g, "")
    .replace(/DELETE FROM sqlite_sequence;\s*/g, "")
    .replace(/INSERT INTO sqlite_sequence\s+VALUES\([^;]+\);\s*/g, "");
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

export function readAttachmentReferences(exportPath) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec(normalizeD1Export(readFileSync(exportPath, "utf8")));
  const refs = [];
  const inline = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name: table } of tables) {
    if (NON_APPLICATION_MEDIA_TABLES.has(table)) continue;
    const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all();
    for (const { name: column } of columns) {
      if (!/(r2_key|photo_key|proof_key|aadhaar_photo_key)$/i.test(column)) continue;
      const rows = db.prepare(`SELECT ${quoteIdentifier(column)} AS value FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(column)} IS NOT NULL`).all();
      for (const row of rows) {
        const value = String(row.value);
        if (value.startsWith("base64:")) inline.push({ table, column, valueType: "inline" });
        else refs.push({ table, column, key: value });
      }
    }
  }
  db.close();
  const unique = new Map(refs.map((ref) => [`${ref.table}:${ref.column}:${ref.key}`, ref]));
  return { refs: [...unique.values()], inline };
}
