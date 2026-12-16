import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const valueFor = (flag) => args[args.indexOf(flag) + 1];
const base = valueFor("--base");
const head = valueFor("--head") ?? "HEAD";

function fail(message) {
  console.error(message);
  process.exit(1);
}

function git(...gitArgs) {
  const result = spawnSync("git", gitArgs, { encoding: "utf8" });
  if (result.status !== 0) fail(result.stderr?.trim() || `git ${gitArgs.join(" ")} failed`);
  return result.stdout;
}

if (!base) fail("Usage: node scripts/detect-mobile-native-change.mjs --base <commit> [--head <commit>]");

const files = git("diff", "--name-only", base, head).split(/\r?\n/).filter(Boolean);
const reasons = [];
const mobileChanged = files.some((file) =>
  /^packages\/shared\//.test(file) ||
  /^apps\/employee-expo\/(?:src\/|App\.tsx$|index\.|package\.json$|package-lock\.json$|app\.json$|app\.config\.ts$|eas\.json$|plugins\/|assets\/)/.test(file));
const nativePackagePattern = /^(expo($|-)|@expo\/|react-native($|-)|@react-native\/|react-native-)/;
const nativeConfigPattern = /(^|\n)[+\-]\s*["']?(plugins|permissions|runtimeVersion|versionCode|version|package|android|ios|icon|splash|updates)["']?\s*:/;

if (files.some((file) => /^apps\/employee-expo\/(android|ios)\//.test(file))) reasons.push("native source tree changed");
if (files.some((file) => /^apps\/employee-expo\/plugins\//.test(file))) reasons.push("Expo config plugin changed");
if (files.some((file) => /^apps\/employee-expo\/assets\/(icon|adaptive-icon|splash|notification-icon)/.test(file))) reasons.push("native asset changed");
if (files.includes("apps/employee-expo/eas.json")) reasons.push("EAS build profile changed");
if (files.includes("apps/employee-expo/app.config.ts")) reasons.push("Expo dynamic config changed");

if (files.includes("apps/employee-expo/app.json")) {
  const diff = git("diff", "--unified=0", base, head, "--", "apps/employee-expo/app.json");
  if (nativeConfigPattern.test(diff)) reasons.push("native Expo configuration changed");
}

for (const manifest of ["apps/employee-expo/package.json", "package.json"]) {
  if (!files.includes(manifest)) continue;
  const before = JSON.parse(git("show", `${base}:${manifest}`));
  const after = JSON.parse(readFileSync(manifest, "utf8"));
  const beforeDeps = { ...(before.dependencies ?? {}), ...(before.devDependencies ?? {}) };
  const afterDeps = { ...(after.dependencies ?? {}), ...(after.devDependencies ?? {}) };
  for (const name of new Set([...Object.keys(beforeDeps), ...Object.keys(afterDeps)])) {
    if (nativePackagePattern.test(name) && beforeDeps[name] !== afterDeps[name]) reasons.push(`native dependency changed: ${name}`);
  }
}

for (const lockfile of ["apps/employee-expo/package-lock.json", "package-lock.json"]) {
  if (!files.includes(lockfile)) continue;
  const diff = git("diff", "--unified=0", base, head, "--", lockfile);
  if (nativePackagePattern.test(diff.replaceAll("node_modules/", ""))) reasons.push(`native lockfile dependency changed: ${lockfile}`);
}

const uniqueReasons = [...new Set(reasons)];
const nativeChanged = uniqueReasons.length > 0;
const mobileInputChanged = mobileChanged || nativeChanged;
console.log(JSON.stringify({ base, head, mobileChanged: mobileInputChanged, nativeChanged, otaCompatible: mobileInputChanged && !nativeChanged, reasons: uniqueReasons, changedFiles: files }, null, 2));
