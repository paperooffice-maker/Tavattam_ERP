import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { validateDeploymentRequest } from "./deployment-guards.mjs";

const [component, environment] = process.argv.slice(2);
const targets = {
  "api:dev": { branch: "dev", config: "apps/api/wrangler.jsonc", worker: "tavattam-erp-api-dev" },
  "web:dev": { branch: "dev", config: "apps/web/wrangler.jsonc", worker: "tavattam-erp-dev" },
  "api:production": { branch: "main", config: "apps/api/wrangler.jsonc", worker: "tavattam-erp-api" },
  "web:production": { branch: "main", config: "apps/web/wrangler.jsonc", worker: "tavattam-erp" },
};

function fail(message) {
  console.error(`Cloudflare Builds safeguard failed: ${message}`);
  process.exit(1);
}

function sourceCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  const value = result.status === 0 ? result.stdout.trim() : "";
  if (/^[0-9a-f]{7,64}$/i.test(value)) return value;
  if (/^[0-9a-f]{7,64}$/i.test(process.env.GITHUB_SHA ?? "")) return process.env.GITHUB_SHA;
  fail("unable to determine the source commit for deployment identity");
}

const target = targets[`${component}:${environment}`];
if (!target) fail("target must be api|web and dev|production");
const branch = process.env.WORKERS_CI_BRANCH;
if (!branch) fail("WORKERS_CI_BRANCH is required; deploys must run in Cloudflare Workers Builds");
try {
  validateDeploymentRequest({ component, environment, branch, accountId: process.env.CLOUDFLARE_ACCOUNT_ID });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (component === "web") {
  if (process.env.REQUIRE_GOOGLE_MAPS_API_KEY !== "true") fail("REQUIRE_GOOGLE_MAPS_API_KEY must be true for frontend builds");
  if (!process.env.VITE_GOOGLE_MAPS_API_KEY?.trim()) fail("VITE_GOOGLE_MAPS_API_KEY is required for frontend builds");
}

const verify = spawnSync(process.execPath, [
  "scripts/verify-deployment-config.mjs", "--environment", environment, "--branch", branch,
], { stdio: "inherit", env: process.env });
if (verify.status !== 0) process.exit(verify.status ?? 1);

const databaseCheck = spawnSync(process.execPath, [
  "scripts/verify-database-compatibility.mjs", "--environment", environment, "--branch", branch,
], { stdio: "inherit", env: process.env });
if (databaseCheck.status !== 0) process.exit(databaseCheck.status ?? 1);

const wrangler = resolve("node_modules", "wrangler", "bin", "wrangler.js");
const deploymentEnv = { ...process.env };
if (component === "web") {
  delete deploymentEnv.WRANGLER_CI_OVERRIDE_NAME;
  delete deploymentEnv.WRANGLER_CI_MATCH_TAG;
} else {
  deploymentEnv.WRANGLER_CI_OVERRIDE_NAME = target.worker;
}
const deployment = spawnSync(process.execPath, [
  wrangler, "deploy", "--config", target.config, "--env", environment,
  "--var", `DEPLOYED_COMMIT:${sourceCommit()}`,
], { stdio: "inherit", env: deploymentEnv });
process.exit(deployment.status ?? 1);
