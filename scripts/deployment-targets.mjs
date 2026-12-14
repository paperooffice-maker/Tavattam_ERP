// Single source of truth for G2C_Construction Cloudflare deployment targets.
// Every deployment script imports this file so resource names cannot drift
// between the safeguard, backup and release scripts.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const ACCOUNT_SUBDOMAIN = "go2clients";

export const targets = Object.freeze({
  dev: Object.freeze({
    label: "testing",
    branch: "dev",
    apiWorker: "g2c-construction-api-dev",
    webWorker: "g2c-construction-dev",
    apiUrl: `https://g2c-construction-api-dev.${ACCOUNT_SUBDOMAIN}.workers.dev`,
    webUrl: `https://g2c-construction-dev.${ACCOUNT_SUBDOMAIN}.workers.dev`,
    databaseName: "g2c-construction-db-dev",
    databaseId: "514f761e-f2b5-4fa7-a3a9-9f81684ab822",
    sourceBucket: "g2c-construction-assets-dev",
    backupBucket: "g2c-construction-backups-dev",
    deployEnvironment: "testing",
    runtimeEnvironment: "development",
  }),
  production: Object.freeze({
    label: "production",
    branch: "main",
    apiWorker: "g2c-construction-api",
    webWorker: "g2c-construction",
    apiUrl: `https://g2c-construction-api.${ACCOUNT_SUBDOMAIN}.workers.dev`,
    webUrl: `https://g2c-construction.${ACCOUNT_SUBDOMAIN}.workers.dev`,
    databaseName: "g2c-construction-db",
    databaseId: "f7624b19-2395-48d7-963b-fee4d369e3e8",
    sourceBucket: "g2c-construction-assets",
    backupBucket: "g2c-construction-backups",
    deployEnvironment: "production",
    runtimeEnvironment: "production",
  }),
});

/** Parses Wrangler JSONC (comments + trailing commas) without extra dependencies. */
export function parseJsonc(text) {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      output += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
      continue;
    }
    output += char;
  }
  return JSON.parse(output.replace(/,(\s*[}\]])/g, "$1"));
}

export function readWranglerConfig(component) {
  return parseJsonc(readFileSync(resolve("apps", component, "wrangler.jsonc"), "utf8"));
}
