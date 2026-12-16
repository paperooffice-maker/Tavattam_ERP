// Deployment safeguard: fails when a branch, Worker name, API service binding,
// WEB_ORIGIN, D1 database, R2 bucket, local dev binding, or mobile bucket
// target does not match the intended environment.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readWranglerConfig, targets } from "./deployment-targets.mjs";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1]);
}

const environment = args.get("--environment");
const branch = args.get("--branch");

function fail(message) {
  console.error(`Deployment safeguard failed: ${message}`);
  process.exit(1);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) fail(`${label} must be ${expected}; received ${actual ?? "undefined"}`);
}

if (!Object.hasOwn(targets, environment)) fail("--environment must be exactly dev or production");

const target = targets[environment];
const other = targets[environment === "dev" ? "production" : "dev"];
assertEqual(branch, target.branch, `${environment} deployment branch`);

const apiConfig = readWranglerConfig("api");
const webConfig = readWranglerConfig("web");
const apiEnvironment = apiConfig.env?.[environment];
const webEnvironment = webConfig.env?.[environment];
const findBinding = (list, key, value) => list?.find((entry) => entry[key] === value);
const database = findBinding(apiEnvironment?.d1_databases, "binding", "DB");
const documents = findBinding(apiEnvironment?.r2_buckets, "binding", "DOCUMENTS");
const backups = findBinding(apiEnvironment?.r2_buckets, "binding", "BACKUPS");
const apiService = findBinding(webEnvironment?.services, "binding", "API");

assertEqual(apiConfig.keep_vars, true, "API dashboard variables and secrets preservation (keep_vars)");
assertEqual(apiEnvironment?.name, target.apiWorker, `${environment} API Worker`);
assertEqual(webEnvironment?.name, target.webWorker, `${environment} frontend Worker`);
assertEqual(apiService?.service, target.apiWorker, `${environment} frontend API service binding`);
assertEqual(apiEnvironment?.vars?.WEB_ORIGIN, target.webUrl, `${environment} WEB_ORIGIN / CORS origin`);
assertEqual(apiEnvironment?.vars?.DEPLOY_ENVIRONMENT, target.deployEnvironment, `${environment} DEPLOY_ENVIRONMENT`);
assertEqual(apiEnvironment?.vars?.ENVIRONMENT, target.runtimeEnvironment, `${environment} ENVIRONMENT`);
assertEqual(database?.database_name, target.databaseName, `${environment} D1 database name`);
assertEqual(database?.database_id, target.databaseId, `${environment} D1 database ID`);
assertEqual(documents?.bucket_name, target.sourceBucket, `${environment} R2 DOCUMENTS bucket`);
assertEqual(backups?.bucket_name, target.backupBucket, `${environment} R2 BACKUPS bucket`);

// Cross-environment leakage checks: no value belonging to the other environment
// may appear anywhere in this environment's API or frontend configuration.
const serialized = JSON.stringify({ api: apiEnvironment, web: webEnvironment });
for (const foreign of [other.apiWorker, other.webUrl, other.apiUrl, other.databaseName, other.databaseId, other.sourceBucket, other.backupBucket]) {
  if (serialized.includes(`"${foreign}"`) || serialized.includes(`${foreign}/`)) {
    fail(`${environment} configuration references ${other.label} resource ${foreign}`);
  }
}
const legacyResourceMarkers = [
  "go2clients",
  "g2c-construction-db",
  "g2c-construction-assets",
  "g2c-construction-backups",
  "514f761e-f2b5-4fa7-a3a9-9f81684ab822",
  "f7624b19-2395-48d7-963b-fee4d369e3e8",
];
if (legacyResourceMarkers.some((marker) => serialized.includes(marker))) {
  fail(`${environment} configuration references a previous-account resource`);
}

if (targets.dev.databaseId === targets.production.databaseId) fail("testing and production D1 IDs must differ");
if (targets.dev.sourceBucket === targets.production.sourceBucket) fail("testing and production R2 buckets must differ");

// Verify local development runtime bindings and scripts never target production or remote by default.
const rootPkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
const apiPkg = JSON.parse(readFileSync(resolve("apps/api/package.json"), "utf8"));
if (!rootPkg.scripts?.dev?.includes("npm:dev:api") || rootPkg.scripts.dev.includes("dev:api:remote")) {
  fail("root package.json dev script must use local npm:dev:api by default");
}
if (!rootPkg.scripts?.["dev:local"]?.includes("npm:dev:api") || rootPkg.scripts["dev:local"].includes("dev:api:remote")) {
  fail("root package.json dev:local script must use local npm:dev:api");
}
if (!rootPkg.scripts?.["dev:remote"]?.includes("npm:dev:api:remote")) {
  fail("root package.json dev:remote script must explicitly use npm:dev:api:remote");
}
if (!apiPkg.scripts?.dev?.includes("--local")) {
  fail("apps/api/package.json dev script must run wrangler dev with --local");
}
if (!apiPkg.scripts?.["dev:remote"]?.includes("--env dev") || apiPkg.scripts["dev:remote"].includes("production")) {
  fail("apps/api/package.json dev:remote script must target --env dev and never production");
}

const localDb = findBinding(apiConfig.d1_databases, "binding", "DB");
const localDocs = findBinding(apiConfig.r2_buckets, "binding", "DOCUMENTS");
const localBackups = findBinding(apiConfig.r2_buckets, "binding", "BACKUPS");
const localApiService = findBinding(webConfig.services, "binding", "API");
assertEqual(apiConfig.vars?.DEPLOY_ENVIRONMENT, "local", "local DEPLOY_ENVIRONMENT");
assertEqual(apiConfig.vars?.WEB_ORIGIN, "http://localhost:5173", "local WEB_ORIGIN");
assertEqual(localDb?.database_name, "g2c-construction-db-local", "local D1 database name");
assertEqual(localDocs?.bucket_name, "g2c-construction-assets-local", "local R2 DOCUMENTS bucket");
assertEqual(localBackups?.bucket_name, "g2c-construction-backups-local", "local R2 BACKUPS bucket");
assertEqual(localApiService?.service, "g2c-construction-api-local", "local frontend API service binding");
if (localDb?.remote === true || localDocs?.remote === true || localBackups?.remote === true) {
  fail("local development Wrangler bindings must not set remote: true");
}

// Mobile releases run through the release-gated Expo workflow; never direct
// push-triggered Expo automation or a competing GitHub mobile workflow.
if (existsSync(resolve(".github/workflows/mobile-ci-cd.yml"))) {
  fail("mobile releases must run through Expo Workflows; remove .github/workflows/mobile-ci-cd.yml");
}
for (const [file, apiUrl] of [
  ["production-mobile.yml", "https://tavattam-erp-api.paperooffice.workers.dev"],
  ["preview-mobile.yml", "https://tavattam-erp-api-dev.paperooffice.workers.dev"],
]) {
  const easWorkflow = readFileSync(resolve("apps/employee-expo/.eas/workflows", file), "utf8");
  if (!easWorkflow.includes(apiUrl)) fail(`${file} must target ${apiUrl}`);
  if (/^\s*push:/m.test(easWorkflow)) fail(`${file} must not have an automatic push trigger`);
  if (!/workflow_dispatch:/.test(easWorkflow)) fail(`${file} must support explicit workflow dispatch`);
  if (!/type: build/.test(easWorkflow)) {
    fail(`${file} must perform an EAS build`);
  }
}
const productionMobile = readFileSync(resolve("apps/employee-expo/.eas/workflows/production-mobile.yml"), "utf8");
if (!/release_mode:/.test(productionMobile) || !/inputs\.release_mode/.test(productionMobile)) {
  fail("production-mobile.yml must declare and honor the release_mode decision");
}
if (!/type: update/.test(productionMobile) || !/type: build/.test(productionMobile) || !/stage_native_apk/.test(productionMobile)) {
  fail("production-mobile.yml must support both compatible OTA updates and native APK staging");
}
const expoConfig = JSON.parse(readFileSync(resolve("apps/employee-expo/app.json"), "utf8")).expo;
assertEqual(expoConfig.owner, "go2clients-app", "Expo owner");
assertEqual(expoConfig.slug, "tavattam-tracking", "Expo slug");
assertEqual(expoConfig.extra?.eas?.projectId, "e5919f27-a970-4f0d-9f09-616d4b57e974", "Expo project ID");
assertEqual(expoConfig.android?.package, "com.tavattam.erp.tracking", "production Android package");

console.log(
  `Verified ${branch} -> ${target.apiWorker}, then ${target.webWorker}; D1 ${target.databaseName}; R2 ${target.sourceBucket}/${target.backupBucket}; origin ${target.webUrl}`,
);
