import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { targets } from "./deployment-targets.mjs";
import { getMigrationPlan, readMigrationNames, validateMigrationPlan } from "./migration-plan.mjs";
import { runSmokeTests } from "./smoke-test.mjs";

// Cloudflare Workers Builds owns CI/build logs. This script is the ordered
// release contract: D1 migrations, API Worker, API health, frontend Worker.
const argv = process.argv.slice(2);
const valueFor = flag => argv[argv.indexOf(flag) + 1];
const environment = valueFor("--environment");
const branch = valueFor("--branch");
const execute = argv.includes("--execute");
function fail(message) { throw new Error(`Release failed: ${message}`); }
function run(command, args, options = {}) {
  const isWrangler = command === "npx" && args[0] === "wrangler";
  const executable = isWrangler ? process.execPath : command;
  const actualArgs = isWrangler ? [resolve("node_modules/wrangler/bin/wrangler.js"), ...args.slice(1)] : args;
  const result = spawnSync(executable, actualArgs, { cwd: resolve("."), encoding: "utf8", stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit", env: { ...process.env, ...(options.env ?? {}) }, maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with ${result.status ?? "signal"}${result.stderr ? `: ${result.stderr.trim()}` : ""}`);
  return result.stdout ?? "";
}
function query(target, command) {
  const parsed = JSON.parse(run("npx", ["wrangler", "d1", "execute", target.databaseName, "--remote", "--env", environment, "--config", "apps/api/wrangler.jsonc", "--command", command, "--json"], { capture: true }));
  if (!Array.isArray(parsed) || !parsed[0]?.success) fail("D1 query failed");
  return parsed[0].results ?? [];
}
async function waitForHealth(url, expected, label) {
  let last = "unavailable";
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(20_000) }); const body = await response.json(); if (response.ok && body.status === "ok" && body.database === "ok" && body.deployment === expected) return body; last = JSON.stringify(body); }
    catch (error) { last = error instanceof Error ? error.message : String(error); }
    await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(10_000, 500 * 2 ** attempt)));
  }
  fail(`${label} did not become healthy: ${last}`);
}
async function main() {
  if (!targets[environment]) fail("--environment must be dev or production");
  const target = targets[environment];
  if (branch !== target.branch) fail(`${environment} requires branch ${target.branch}`);
  run(process.execPath, ["scripts/verify-deployment-config.mjs", "--environment", environment, "--branch", branch]);
  const localNames = readMigrationNames();
  const applied = query(target, "SELECT name FROM d1_migrations ORDER BY id").map(row => row.name);
  const plan = getMigrationPlan({ localNames, appliedNames: applied });
  const errors = validateMigrationPlan(plan).filter(error => !error.includes("Duplicate migration prefixes"));
  if (errors.length) fail(errors.join("; "));
  console.log(JSON.stringify({ phase: "preflight", environment, branch, database: target.databaseName, pendingMigrations: plan.pending }, null, 2));
  if (!execute) { console.log("Dry run complete. No migration or deployment was executed."); return; }
  if (plan.pending.length) run("npx", ["wrangler", "d1", "migrations", "apply", target.databaseName, "--remote", "--env", environment, "--config", "apps/api/wrangler.jsonc"]);
  const after = query(target, "SELECT name FROM d1_migrations ORDER BY id").map(row => row.name);
  const afterPlan = getMigrationPlan({ localNames, appliedNames: after });
  if (afterPlan.pending.length || afterPlan.unknownApplied.length) fail(`migration ledger verification failed: pending=${afterPlan.pending.length}, unknown=${afterPlan.unknownApplied.length}`);
  const releaseEnv = { WORKERS_CI_BRANCH: branch, RELEASE_DATABASE_VERIFIED: "true", RELEASE_ID: process.env.RELEASE_ID ?? `${environment}-${Date.now()}` };
  run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "api", environment], { env: releaseEnv });
  const apiHealth = await waitForHealth(`${target.apiUrl}/api/health`, target.deployEnvironment, "API Worker");
  run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "web", environment], { env: releaseEnv });
  await waitForHealth(`${target.webUrl}/api/health`, target.deployEnvironment, "frontend API proxy");
  await runSmokeTests(environment);
  console.log(JSON.stringify({ phase: "release-complete", environment, revision: apiHealth.revision ?? null, migrationCount: after.length, mobileReleaseSignal: "cloudflare-release-complete" }, null, 2));
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
