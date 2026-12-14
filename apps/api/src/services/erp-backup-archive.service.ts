import { z } from "zod";
import { backupTypes } from "@tavattam/shared";
import { sha256 } from "../lib/crypto";
import { ApiError } from "../lib/http";
import type { Env } from "../types";
import { privateBackupStorage } from "./erp-backup.service";

const artifact = z.object({ key: z.string(), bytes: z.number().int().nonnegative(), sha256: z.string() });
const manifestSchema = z.object({
  formatVersion: z.literal(1), id: z.uuid(), type: z.enum(backupTypes), createdAt: z.iso.datetime(),
  schemaVersion: z.string(), migrations: z.array(z.string()),
  schema: z.array(z.object({ type: z.string(), name: z.string(), tbl_name: z.string(), sql: z.string() })),
  tables: z.array(z.object({ name: z.string(), columns: z.array(z.string()), rows: z.number().int().nonnegative(), parts: z.array(artifact) })),
  files: z.array(z.object({ sourceKey: z.string().min(1), size: z.number().int().nonnegative(), version: z.string().optional(),
    httpMetadata: z.record(z.string(), z.string()).optional(), customMetadata: z.record(z.string(), z.string()).optional(), parts: z.array(artifact).min(1) })),
});
export type RecoveryManifest = z.infer<typeof manifestSchema>;
export type RecoveryArtifact = z.infer<typeof artifact>;

export function corruptBackup() {
  return new ApiError(409, "BACKUP_CORRUPT", "The backup manifest or a backup part is missing, incomplete or has an invalid checksum.");
}

export async function readRecoveryArtifact(bucket: R2Bucket, item: RecoveryArtifact) {
  const object = await bucket.get(item.key);
  if (!object) throw corruptBackup();
  if (object.size !== item.bytes) {
    await object.body.cancel();
    throw corruptBackup();
  }
  const bytes = await object.arrayBuffer();
  if (await sha256(bytes) !== item.sha256) throw corruptBackup();
  return bytes;
}

export async function loadRecoveryManifest(env: Env, id: string) {
  const row = await env.DB.prepare(`SELECT r2_key, CASE WHEN json_valid(table_counts) THEN
    json_extract(table_counts,'$.manifestSha256') END AS checksum
    FROM system_backups WHERE id=? AND status='VERIFIED'`).bind(id).first<{ r2_key: string | null; checksum: string | null }>();
  if (!row) throw new ApiError(404, "BACKUP_NOT_VERIFIED", "Choose a verified backup.");
  const prefix = `recovery-v1/${id}/`;
  if (!row.r2_key?.startsWith(prefix + "manifest.json/") || !row.checksum) {
    throw new ApiError(409, "BACKUP_FORMAT_UNSUPPORTED", "This backup was made before portable recovery packages were available.");
  }
  const bucket = privateBackupStorage(env);
  const object = await bucket.head(row.r2_key);
  if (!object || object.size > 8 * 1024 * 1024) throw corruptBackup();
  const raw = await readRecoveryArtifact(bucket, { key: row.r2_key, sha256: row.checksum, bytes: object.size });
  let manifest: RecoveryManifest;
  try { manifest = manifestSchema.parse(JSON.parse(new TextDecoder().decode(raw))); }
  catch { throw corruptBackup(); }
  const parts = [...manifest.tables.flatMap(table => table.parts), ...manifest.files.flatMap(file => file.parts)];
  if (manifest.id !== id || new Set(manifest.tables.map(table => table.name)).size !== manifest.tables.length ||
    new Set(manifest.files.map(file => file.sourceKey)).size !== manifest.files.length ||
    new Set(parts.map(part => part.key)).size !== parts.length ||
    parts.some(part => !part.key.startsWith(prefix) || !/^[\w/-]+$/.test(part.key) || part.bytes > 16 * 1024 * 1024) ||
    manifest.files.some(file => file.parts.reduce((sum, part) => sum + part.bytes, 0) !== file.size)) {
    throw corruptBackup();
  }
  return { manifest, raw, parts, bucket, checksum: row.checksum };
}

const blockSize = 512;
const encoder = new TextEncoder();

function tarHeader(path: string, size: number) {
  const bytes = new Uint8Array(blockSize);
  const octal = (n: number, length: number) => n.toString(8).padStart(length - 1, "0") + "\0";
  const write = (value: string, offset: number) => bytes.set(encoder.encode(value), offset);
  if (path.length > 100) {
    const split = path.lastIndexOf("/");
    if (split < 1 || split > 155 || path.length - split - 1 > 100) throw corruptBackup();
    write(path.slice(0, split), 345);
    write(path.slice(split + 1), 0);
  } else write(path, 0);
  write(octal(0o600, 8), 100);
  write(octal(0, 8), 108);
  write(octal(0, 8), 116);
  write(octal(size, 12), 124);
  write(octal(0, 12), 136);
  write("        ", 148);
  write("0", 156);
  write("ustar\0", 257);
  write("00", 263);
  write(bytes.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return bytes;
}

export async function createBackupDownload(env: Env, id: string) {
  const archive = await loadRecoveryManifest(env, id);
  // Leave room for authentication, catalogue lookups and auditing within the internal subrequest budget.
  if (archive.parts.length > 900) {
    throw new ApiError(422, "BACKUP_DOWNLOAD_LIMIT", "This backup has too many parts for a single download.");
  }
  return archive;
}

export function streamRecoveryTar(archive: Awaited<ReturnType<typeof createBackupDownload>>,
  outcome: (status: "COMPLETE" | "FAILED" | "INTERRUPTED") => Promise<void>, beforeRead?: () => Promise<void>) {
  const padding = (size: number) => new Uint8Array((blockSize - size % blockSize) % blockSize);
  let cursor = -1;
  let ended = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await beforeRead?.();
        const item = archive.parts[cursor++];
        if (cursor === 0) {
          controller.enqueue(tarHeader("manifest.json", archive.raw.byteLength));
          controller.enqueue(new Uint8Array(archive.raw));
          controller.enqueue(padding(archive.raw.byteLength));
        } else if (item) {
          const data = await readRecoveryArtifact(archive.bucket, item);
          controller.enqueue(tarHeader(item.key, item.bytes));
          controller.enqueue(new Uint8Array(data));
          controller.enqueue(padding(item.bytes));
        } else {
          ended = true;
          await outcome("COMPLETE");
          controller.enqueue(new Uint8Array(2 * blockSize));
          controller.close();
        }
      } catch {
        if (ended) return void controller.error(new Error("Backup download could not complete."));
        ended = true;
        try { await outcome("FAILED"); } finally { controller.error(new Error("Backup download could not complete.")); }
      }
    },
    async cancel() {
      if (!ended) {
        ended = true;
        await outcome("INTERRUPTED");
      }
    },
  });
}
