import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { targets } from "./deployment-targets.mjs";
import { readMigrationNames } from "./migration-plan.mjs";
import { readAttachmentReferences } from "./release-backup-references.mjs";

const supportedValueFlags = new Set(["--environment", "--branch", "--fixture-export", "--r2-persist"]);
const supportedBooleanFlags = new Set(["--execute", "--local-r2"]);

function parseArgs(argv) {
  const parsed = { values: {}, flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("--")) fail(`unexpected argument: ${flag}`);
    if (supportedBooleanFlags.has(flag)) {
      if (parsed.flags.has(flag)) fail(`duplicate argument: ${flag}`);
      parsed.flags.add(flag);
      continue;
    }
    if (!supportedValueFlags.has(flag)) fail(`unknown argument: ${flag}`);
    if (Object.hasOwn(parsed.values, flag)) fail(`duplicate argument: ${flag}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) fail(`${flag} requires a value`);
    parsed.values[flag] = value;
    index += 1;
  }
  return parsed;
}

const parsedArgs = parseArgs(process.argv.slice(2));
const args = parsedArgs.flags;
const environment = parsedArgs.values["--environment"];
const branch = parsedArgs.values["--branch"];
const fixtureExport = parsedArgs.values["--fixture-export"] ?? null;
const r2PersistTo = parsedArgs.values["--r2-persist"] ?? null;
const releaseId = process.env.RELEASE_ID ?? `${environment}-${Date.now()}`;
const execute = args.has("--execute");
const localR2 = args.has("--local-r2");

function fail(message) {
  throw new Error(`Release backup failed: ${message}`);
}

function run(command, commandArgs, options = {}) {
  const wrangler = resolve("node_modules", "wrangler", "bin", "wrangler.js");
  const useWrangler = command === "npx" && commandArgs[0] === "wrangler";
  const executable = useWrangler ? process.execPath : command;
  const args = useWrangler ? [wrangler, ...commandArgs.slice(1)] : commandArgs;
  const result = spawnSync(executable, args, {
    cwd: resolve("."),
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    fail(`${command} ${commandArgs.join(" ")} exited with ${result.status ?? "signal"}${result.stderr ? `: ${result.stderr.trim()}` : ""}`);
  }
  return result.stdout ?? "";
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function upload(bucket, key, file, contentType) {
  run("npx", ["wrangler", "r2", "object", "put", `${bucket}/${key}`, ...(localR2 ? ["--local", "--persist-to", r2PersistTo] : ["--remote"]), "--file", file, "--force", ...(contentType ? ["--content-type", contentType] : [])]);
}

function download(bucket, key, file) {
  mkdirSync(dirname(file), { recursive: true });
  run("npx", ["wrangler", "r2", "object", "get", `${bucket}/${key}`, ...(localR2 ? ["--local", "--persist-to", r2PersistTo] : ["--remote"]), "--file", file]);
}

if (!targets[environment]) fail("--environment must be dev or production");
const target = {
  ...targets[environment],
  ...(fixtureExport ? { sourceBucket: "phase2-source-test", backupBucket: "phase2-backup-test" } : {}),
};
if (branch !== target.branch) fail(`${environment} requires branch ${target.branch}; received ${branch}`);
if (target.sourceBucket === target.backupBucket) fail("source and backup R2 buckets must differ");
if (fixtureExport && (environment !== "dev" || !localR2 || !r2PersistTo)) fail("fixture mode requires dev, --local-r2 and --r2-persist");
if (localR2 && !r2PersistTo) fail("--local-r2 requires --r2-persist");
if (!execute) {
  console.log(JSON.stringify({ mode: "dry-run", environment, branch, database: target.databaseName, backupBucket: target.backupBucket, releaseId }, null, 2));
  process.exit(0);
}
if (environment === "production" && process.env.RELEASE_APPROVED !== "true") {
  fail("production backup requires RELEASE_APPROVED=true from the protected deployment environment");
}

const workDir = mkdtempSync(join(tmpdir(), "g2c-release-backup-"));
const exportPath = join(workDir, "database.sql");
const manifestPath = join(workDir, "manifest.json");
const checksumPath = join(workDir, "database.sha256");
try {
  if (fixtureExport) {
    if (!existsSync(fixtureExport)) fail(`fixture export does not exist: ${fixtureExport}`);
    writeFileSync(exportPath, readFileSync(fixtureExport));
  } else {
    run("npx", ["wrangler", "d1", "export", target.databaseName, "--remote", "--config", "apps/api/wrangler.jsonc", "--output", exportPath, "--compatibility", "sqlite3_cli_only", "--skip-confirmation"]);
  }
  if (!existsSync(exportPath) || readFileSync(exportPath).length === 0) fail("D1 export was empty");

  const databaseSha256 = sha256(exportPath);
  writeFileSync(checksumPath, `${databaseSha256}  database.sql\n`);
  const attachments = readAttachmentReferences(exportPath);
  const manifest = {
    formatVersion: 1,
    type: "PRE_MIGRATION_RELEASE_BACKUP",
    releaseId,
    environment,
    createdAt: new Date().toISOString(),
    database: { name: target.databaseName, id: target.databaseId, exportFile: "database.sql", sha256: databaseSha256 },
    migrations: { repository: readMigrationNames(), ledgerPreservedInExport: true },
    attachments: { sourceBucket: target.sourceBucket, backupPrefix: `releases/${releaseId}/attachments/`, references: attachments.refs, inlineValues: attachments.inline },
    recovery: { restoreDatabase: "Download database.sql and restore into a disposable D1-compatible SQLite/D1 target after approval.", restoreAttachments: "Copy objects from the release attachment prefix back to the isolated target bucket; never overwrite production automatically." },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const prefix = `releases/${releaseId}`;
  upload(target.backupBucket, `${prefix}/database.sql`, exportPath, "application/sql");
  upload(target.backupBucket, `${prefix}/database.sha256`, checksumPath, "text/plain");
  upload(target.backupBucket, `${prefix}/manifest.json`, manifestPath, "application/json");

  for (const [index, ref] of attachments.refs.entries()) {
    const sourceFile = join(workDir, "attachments", String(index));
    download(target.sourceBucket, ref.key, sourceFile);
    upload(target.backupBucket, `${prefix}/attachments/${ref.key}`, sourceFile);
    ref.backupKey = `${prefix}/attachments/${ref.key}`;
    ref.sha256 = sha256(sourceFile);
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  upload(target.backupBucket, `${prefix}/manifest.json`, manifestPath, "application/json");

  const verificationDir = join(workDir, "verify");
  const downloadedDatabase = join(verificationDir, "database.sql");
  const downloadedManifest = join(verificationDir, "manifest.json");
  download(target.backupBucket, `${prefix}/database.sql`, downloadedDatabase);
  download(target.backupBucket, `${prefix}/manifest.json`, downloadedManifest);
  if (sha256(downloadedDatabase) !== databaseSha256) fail("uploaded database checksum did not verify");
  if (JSON.parse(readFileSync(downloadedManifest, "utf8")).releaseId !== releaseId) fail("uploaded manifest did not verify");

  console.log(JSON.stringify({ mode: "executed", environment, releaseId, databaseSha256, attachmentReferences: attachments.refs.length, backupPrefix: prefix }, null, 2));
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
