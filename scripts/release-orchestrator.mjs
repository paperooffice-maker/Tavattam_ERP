import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { targets } from "./deployment-targets.mjs";
import { getMigrationPlan, readMigrationNames, validateMigrationPlan } from "./migration-plan.mjs";
import {
  classifyDatabaseObjects,
  collectProductionRuntimeSecrets,
  collectMissingProductionUploadSecret,
  determineReleaseMode,
  interpretWorkerDeploymentCheck,
} from "./release-state.mjs";
import { runSmokeTests } from "./smoke-test.mjs";

const argv = process.argv.slice(2);
const valueFor = (flag) => argv[argv.indexOf(flag) + 1];
const environment = valueFor("--environment");
const branch = valueFor("--branch");
const execute = argv.includes("--execute");

function fail(message) {
  throw new Error(`Release orchestration failed: ${message}`);
}

function runRaw(command, commandArgs, options = {}) {
  const wrangler = resolve("node_modules", "wrangler", "bin", "wrangler.js");
  const useWrangler = command === "npx" && commandArgs[0] === "wrangler";
  const executable = useWrangler ? process.execPath : command;
  const args = useWrangler ? [wrangler, ...commandArgs.slice(1)] : commandArgs;
  return spawnSync(executable, args, {
    cwd: resolve("."),
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    env: { ...process.env, ...(options.env ?? {}) },
    maxBuffer: 32 * 1024 * 1024,
  });
}

function run(command, commandArgs, options = {}) {
  const result = runRaw(command, commandArgs, options);
  if (result.status !== 0) {
    fail(`${command} ${commandArgs.join(" ")} exited with ${result.status ?? "signal"}${result.stderr ? `: ${result.stderr.trim()}` : ""}`);
  }
  return result.stdout ?? "";
}

function checkWorkerExists(component, envName) {
  const result = runRaw(
    "npx",
    ["wrangler", "deployments", "list", "--env", envName, "--config", `apps/${component}/wrangler.jsonc`, "--json"],
    { capture: true },
  );
  return interpretWorkerDeploymentCheck(result).exists;
}

function listWorkerSecretNames(envName) {
  const output = run(
    "npx",
    ["wrangler", "secret", "list", "--config", "apps/api/wrangler.jsonc", "--env", envName, "--format", "json"],
    { capture: true },
  );
  const parsed = JSON.parse(output || "[]");
  return Array.isArray(parsed) ? parsed.map((entry) => entry.name).filter(Boolean) : [];
}

function uploadWorkerSecrets(envName, secrets) {
  const entries = Object.entries(secrets);
  if (entries.length === 0) return;
  const workDir = mkdtempSync(join(tmpdir(), "g2c-prod-secrets-"));
  const secretsFile = join(workDir, "secrets.json");
  try {
    writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    run("npx", ["wrangler", "secret", "bulk", secretsFile, "--config", "apps/api/wrangler.jsonc", "--env", envName], {
      capture: true,
    });
    console.log(JSON.stringify({ phase: "bootstrap-secrets-uploaded", environment: envName, keys: entries.map(([key]) => key) }));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function runJson(command, commandArgs) {
  const output = run(command, commandArgs, { capture: true });
  try {
    return JSON.parse(output);
  } catch {
    fail(`expected JSON from ${command} ${commandArgs.join(" ")}`);
  }
}

async function fetchOk(url, label) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) fail(`${label} returned HTTP ${response.status}`);
  return response;
}

async function waitForApiReady(target, attempts = 6) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${target.apiUrl}/api/health`, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) {
        const health = await response.json();
        if (health.database === "ok" && health.deployment === target.deployEnvironment) return health;
        lastError = new Error(`API health check mismatch: ${JSON.stringify(health)}`);
      } else {
        lastError = new Error(`API health returned HTTP ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts - 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 2 ** attempt * 1_000));
  }
  fail(`API Worker did not become ready after deployment: ${lastError instanceof Error ? lastError.message : lastError}`);
}

async function waitForFrontendReady(target, attempts = 6) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(target.webUrl, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return;
      lastError = new Error(`Frontend returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts - 1) await new Promise((resolveDelay) => setTimeout(resolveDelay, 2 ** attempt * 1_000));
  }
  fail(`Frontend Worker did not become ready after deployment: ${lastError instanceof Error ? lastError.message : lastError}`);
}

async function maintenanceControl(target, action, input) {
  const secret = process.env.RELEASE_CONTROL_SECRET;
  if (!secret) fail("RELEASE_CONTROL_SECRET is required for the external maintenance gate");
  const response = await fetch(`${target.apiUrl}/api/internal/maintenance`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...(input ?? {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) fail(`maintenance action ${action} returned HTTP ${response.status}`);
  return response.json();
}

async function drainMaintenance(target, releaseId) {
  try {
    await maintenanceControl(target, "begin", { owner: releaseId });
  } catch (error) {
    // Cloudflare secret updates can take a short time to reach the newly
    // activated Worker version. Retry only the authenticated begin request;
    // persistent authentication failures still abort the release safely.
    if (error instanceof Error && error.message.includes("HTTP 401")) {
      for (const delayMs of [1_000, 3_000, 5_000, 10_000]) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        try {
          await maintenanceControl(target, "begin", { owner: releaseId });
          return drainMaintenanceAfterBegin(target, releaseId);
        } catch (retryError) {
          if (!(retryError instanceof Error) || !retryError.message.includes("HTTP 401")) throw retryError;
        }
      }
    }
    // In testing (dev), an older deployed MaintenanceGate may hold orphaned leases
    // in DRAINING state and reject /begin with 409; deploy the updated API Worker first
    // so the new MaintenanceGate can recover stale leases.
    if (environment === "dev" && error instanceof Error && error.message.includes("HTTP 409")) {
      run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "api", environment], {
        env: { WORKERS_CI_BRANCH: branch, RELEASE_DATABASE_VERIFIED: "true", RELEASE_ID: releaseId },
      });
      await maintenanceControl(target, "begin", { owner: releaseId });
    } else {
      throw error;
    }
  }
  return drainMaintenanceAfterBegin(target, releaseId);
}

async function drainMaintenanceAfterBegin(target, releaseId) {
  const deadline = Date.now() + 5 * 60_000;
  let lastLogAt = 0;
  const boundaryId = `${releaseId}-legacy-boundary`;
  while (Date.now() < deadline) {
    const state = await maintenanceControl(target, "status");
    const now = Date.now();
    if (now - lastLogAt >= 10_000 || state.activeRequests === 0) {
      console.log(JSON.stringify({
        phase: "maintenance-drain",
        environment,
        mode: state.mode,
        activeRequests: state.activeRequests,
        generation: state.generation,
        updatedAt: state.updatedAt,
        remainingSeconds: Math.max(0, Math.ceil((deadline - now) / 1000)),
      }));
      lastLogAt = now;
    }
    if (state.mode === "DRAINING" && state.activeRequests > 0) {
      await maintenanceControl(target, "recover", { expectedGeneration: state.generation, minStaleMs: 5 * 60_000, boundaryId, owner: releaseId }).catch(() => undefined);
    }
    if (state.activeRequests === 0) {
      await maintenanceControl(target, "activate");
      return;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
  const state = await maintenanceControl(target, "status");
  fail(`maintenance drain did not reach zero active requests within 5 minutes (mode=${state.mode}, activeRequests=${state.activeRequests}, generation=${state.generation}, updatedAt=${state.updatedAt})`);
}

function query(target, command) {
  const response = runJson("npx", [
    "wrangler", "d1", "execute", target.databaseName, "--remote",
    "--env", environment, "--config", "apps/api/wrangler.jsonc", "--command", command, "--json",
  ]);
  if (!Array.isArray(response) || !response[0]?.success) fail("D1 query did not succeed");
  return response[0].results ?? [];
}

function verifySchema(target) {
  const required = [
    "users", "projects", "clients", "financial_accounts", "ledger_entries",
    "employee_salary_date_ownership", "employee_salary_frozen_days",
    "employee_salary_daily_allocations", "erp_restore_jobs", "erp_reset_jobs",
    "erp_plan_change_jobs", "system_backups",
  ];
  const placeholders = required.map((name) => `'${name}'`).join(",");
  const rows = query(target, `SELECT name,type FROM sqlite_master WHERE name IN (${placeholders}) ORDER BY name`);
  const found = new Set(rows.map((row) => row.name));
  const missing = required.filter((name) => !found.has(name));
  if (missing.length) fail(`required schema objects are missing: ${missing.join(", ")}`);
  const foreignKeys = query(target, "PRAGMA foreign_key_check");
  if (foreignKeys.length) fail(`foreign-key verification returned ${foreignKeys.length} violations`);
  return rows;
}

async function main() {
  if (!targets[environment]) fail("--environment must be dev or production");
  const target = targets[environment];
  if (branch !== target.branch) fail(`${environment} requires branch ${target.branch}; received ${branch}`);
  run(process.execPath, ["scripts/verify-deployment-config.mjs", "--environment", environment, "--branch", branch]);

  const apiWorkerExists = checkWorkerExists("api", environment);
  const webWorkerExists = checkWorkerExists("web", environment);
  const dbObjects = query(
    target,
    "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
  );
  const database = classifyDatabaseObjects(dbObjects.map((row) => row.name));
  const releaseMode = determineReleaseMode({
    environment,
    apiWorkerExists,
    webWorkerExists,
    database,
    bootstrapApproved: process.env.PRODUCTION_BOOTSTRAP_APPROVED === "true",
  });

  const localNames = readMigrationNames();
  const ledgerRows = database.hasD1Migrations ? query(target, "SELECT name FROM d1_migrations ORDER BY id") : [];
  const plan = getMigrationPlan({ localNames, appliedNames: ledgerRows.map((row) => row.name) });
  const planErrors = validateMigrationPlan(plan).filter((error) => !error.includes("Duplicate migration prefixes"));
  if (planErrors.length) fail(planErrors.join("; "));

  console.log(JSON.stringify({
    phase: "preflight",
    environment,
    releaseMode: releaseMode.mode,
    releaseReason: releaseMode.reason,
    apiWorkerExists,
    webWorkerExists,
    databaseEmpty: database.isEmpty,
    database: target.databaseName,
    databaseId: target.databaseId,
    pendingMigrations: plan.pending,
    duplicatePrefixes: plan.duplicatePrefixes,
  }, null, 2));
  if (!execute) {
    console.log("Dry run complete. No backup, migration or deployment was executed.");
    return;
  }
  if (environment === "production" && process.env.RELEASE_APPROVED !== "true") {
    fail("production requires RELEASE_APPROVED=true from the protected deployment environment");
  }
  if (process.env.RELEASE_AUTOMATION_ENABLED !== "true") {
    fail("execution requires RELEASE_AUTOMATION_ENABLED=true from the protected deployment environment");
  }
  if (process.env.RELEASE_EXECUTION_APPROVED !== "true") fail("execution requires RELEASE_EXECUTION_APPROVED=true");
  if (process.env.RELEASE_MAINTENANCE_CONFIRMED !== "true") {
    fail("execution requires RELEASE_MAINTENANCE_CONFIRMED=true; an external maintenance/write-protection control must be active before backup or migration");
  }
  const releaseId = process.env.RELEASE_ID ?? `${environment}-${Date.now()}`;

  if (releaseMode.mode === "bootstrap") {
    const existingSecretNames = apiWorkerExists ? listWorkerSecretNames(environment) : [];
    const runtimeSecrets = {
      ...collectProductionRuntimeSecrets(process.env, existingSecretNames, environment),
      ...collectMissingProductionUploadSecret(process.env, existingSecretNames, environment),
    };
    if (existingSecretNames.includes("MOBILE_RELEASE_UPLOAD_SECRET")) delete runtimeSecrets.MOBILE_RELEASE_UPLOAD_SECRET;

    try {
      if (database.hasD1Migrations && plan.pending.length > 0) {
        run(process.execPath, ["scripts/create-release-backup.mjs", "--environment", environment, "--branch", branch, "--execute"], { env: { RELEASE_ID: releaseId } });
      }
      if (plan.pending.length > 0) {
        run("npx", ["wrangler", "d1", "migrations", "apply", target.databaseName, "--remote", "--env", environment, "--config", "apps/api/wrangler.jsonc"], { env: { RELEASE_ID: releaseId } });
      }

      const afterRows = query(target, "SELECT name FROM d1_migrations ORDER BY id");
      const afterPlan = getMigrationPlan({ localNames, appliedNames: afterRows.map((row) => row.name) });
      if (afterPlan.pending.length || afterPlan.unknownApplied.length) fail(`migration ledger verification failed: pending=${afterPlan.pending.length}, unknown=${afterPlan.unknownApplied.length}`);
      verifySchema(target);

      const releaseEnv = { WORKERS_CI_BRANCH: branch, RELEASE_DATABASE_VERIFIED: "true", RELEASE_ID: releaseId };
      run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "api", environment], { env: releaseEnv });
      uploadWorkerSecrets(environment, runtimeSecrets);

      const attachedSecrets = new Set(listWorkerSecretNames(environment));
      for (const requiredSecret of ["SESSION_PEPPER", "RELEASE_CONTROL_SECRET", "MOBILE_RELEASE_UPLOAD_SECRET"]) {
        if (!attachedSecrets.has(requiredSecret)) {
          fail(`required production runtime secret ${requiredSecret} is not attached to ${target.apiWorker}`);
        }
      }

      await waitForApiReady(target);
      await maintenanceControl(target, "begin", { owner: releaseId });
      await maintenanceControl(target, "activate");
      run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "web", environment], { env: releaseEnv });
      await waitForFrontendReady(target);
      await runSmokeTests(environment);
      await maintenanceControl(target, "open");
      console.log(JSON.stringify({ phase: "release-complete", mode: "bootstrap", environment, releaseId, migrationCount: afterRows.length, mobileReleaseSignal: "release-complete" }, null, 2));
      return;
    } catch (error) {
      console.error(`Initial ${environment} bootstrap failed; inspect maintenance gate and partial state before retrying.`);
      throw error;
    }
  }

  // The release controller authenticates against the Worker secret. Keep the
  // deployed value aligned with the protected GitHub Actions secret before
  // opening the maintenance gate, including for existing environments.
  const existingSecretNames = listWorkerSecretNames(environment);
  const missingUploadSecret = collectMissingProductionUploadSecret(process.env, existingSecretNames, environment);
  uploadWorkerSecrets(environment, { RELEASE_CONTROL_SECRET: process.env.RELEASE_CONTROL_SECRET, ...missingUploadSecret });
  await drainMaintenance(target, releaseId);

  try {
    if (plan.pending.length) {
      run(process.execPath, ["scripts/create-release-backup.mjs", "--environment", environment, "--branch", branch, "--execute"], { env: { RELEASE_ID: releaseId } });
      run("npx", ["wrangler", "d1", "migrations", "apply", target.databaseName, "--remote", "--env", environment, "--config", "apps/api/wrangler.jsonc"] , { env: { RELEASE_ID: releaseId } });
    }

    const afterRows = query(target, "SELECT name FROM d1_migrations ORDER BY id");
    const afterPlan = getMigrationPlan({ localNames, appliedNames: afterRows.map((row) => row.name) });
    if (afterPlan.pending.length || afterPlan.unknownApplied.length) fail(`migration ledger verification failed: pending=${afterPlan.pending.length}, unknown=${afterPlan.unknownApplied.length}`);
    verifySchema(target);

    const releaseEnv = { WORKERS_CI_BRANCH: branch, RELEASE_DATABASE_VERIFIED: "true", RELEASE_ID: releaseId };
    run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "api", environment], { env: releaseEnv });
    const attachedSecrets = new Set(listWorkerSecretNames(environment));
    for (const requiredSecret of ["SESSION_PEPPER", "RELEASE_CONTROL_SECRET", "MOBILE_RELEASE_UPLOAD_SECRET"]) {
      if (!attachedSecrets.has(requiredSecret)) fail(`required production runtime secret ${requiredSecret} is not attached to ${target.apiWorker}`);
    }
    const apiHealthRes = await fetchOk(`${target.apiUrl}/api/health`, "API health check");
    const apiHealth = await apiHealthRes.json();
    if (apiHealth.database !== "ok" || apiHealth.deployment !== target.deployEnvironment) {
      fail(`API health check mismatch: ${JSON.stringify(apiHealth)}`);
    }
    if (process.env.GITHUB_SHA && apiHealth.revision && apiHealth.revision !== process.env.GITHUB_SHA) {
      console.warn(`API revision label is stale (${apiHealth.revision}); deployment health and environment checks passed.`);
    }
    run(process.execPath, ["scripts/deploy-cloudflare-build.mjs", "web", environment], { env: releaseEnv });
    await runSmokeTests(environment);
    await maintenanceControl(target, "open");
    console.log(JSON.stringify({ phase: "release-complete", mode: "normal", environment, releaseId, migrationCount: afterRows.length, mobileReleaseSignal: "release-complete" }, null, 2));
  } catch (error) {
    console.error("Release failed while maintenance remains active; recovery approval is required to reopen the gate.");
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

