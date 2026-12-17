import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ACCOUNT_ID } from "./deployment-targets.mjs";

const [component, environment] = process.argv.slice(2);
const targets = {
  "api:dev": {
    branch: "dev",
    config: "apps/api/wrangler.jsonc",
    worker: "tavattam-erp-api-dev",
  },
  "web:dev": {
    branch: "dev",
    config: "apps/web/wrangler.jsonc",
    worker: "tavattam-erp-dev",
  },
  "api:production": {
    branch: "main",
    config: "apps/api/wrangler.jsonc",
    worker: "tavattam-erp-api",
  },
  "web:production": {
    branch: "main",
    config: "apps/web/wrangler.jsonc",
    worker: "tavattam-erp",
  },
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

if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== ACCOUNT_ID) {
  fail(`CLOUDFLARE_ACCOUNT_ID must target the approved Paperooffice account ${ACCOUNT_ID}`);
}

const accountCheck = spawnSync(
  process.execPath,
  [resolve("node_modules", "wrangler", "bin", "wrangler.js"), "whoami"],
  { encoding: "utf8", env: process.env },
);
if (accountCheck.status !== 0 || !accountCheck.stdout.includes(ACCOUNT_ID)) {
  fail(`authenticated Wrangler account must be ${ACCOUNT_ID}; refuse deployment`);
}

if (process.env.RELEASE_DATABASE_VERIFIED !== "true") {
  fail("direct Worker deployment is blocked; run scripts/release-orchestrator.mjs after migration and schema verification");
}

const branch = process.env.WORKERS_CI_BRANCH;
if (!branch)
  fail("WORKERS_CI_BRANCH is required; deploys must run in Cloudflare Builds");
if (branch !== target.branch) {
  fail(
    `${component}:${environment} requires branch ${target.branch}; received ${branch}`,
  );
}

const verify = spawnSync(
  process.execPath,
  [
    "scripts/verify-deployment-config.mjs",
    "--environment",
    environment,
    "--branch",
    branch,
  ],
  { stdio: "inherit" },
);
if (verify.status !== 0) process.exit(verify.status ?? 1);

const command = process.execPath;
const wrangler = resolve("node_modules", "wrangler", "bin", "wrangler.js");
const deploymentEnv = { ...process.env };
if (component === "web") {
  // The native build is attached to the API Worker, so Workers Builds injects
  // its name into WRANGLER_CI_OVERRIDE_NAME. Remove that build-owner override
  // for the frontend child deployment; the web Wrangler environment already
  // names the existing frontend Worker correctly.
  delete deploymentEnv.WRANGLER_CI_OVERRIDE_NAME;
  delete deploymentEnv.WRANGLER_CI_MATCH_TAG;
} else {
  deploymentEnv.WRANGLER_CI_OVERRIDE_NAME = target.worker;
}
const deployment = spawnSync(
  command,
  [wrangler, "deploy", "--config", target.config, "--env", environment, "--var", `DEPLOYED_COMMIT:${sourceCommit()}`],
  {
    stdio: "inherit",
    env: deploymentEnv,
  },
);
process.exit(deployment.status ?? 1);

