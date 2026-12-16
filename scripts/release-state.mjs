// Pure state-detection and validation helpers for controlled Cloudflare releases
// and one-time initial production bootstrap.

const SCRIPT_NOT_FOUND_PATTERN =
  /10007|script_not_found|does not exist on your account|worker.*not found/i;

const AUTH_OR_INFRA_ERROR_PATTERN =
  /10000|9109|authentication error|unauthorized|forbidden|invalid.*token|unable to authenticate|network|timed out|etimedout|econnrefused|enotfound/i;

/**
 * Interprets `wrangler deployments list --json` output without treating
 * arbitrary HTTP 404s or credential/network failures as uninitialized state.
 */
export function interpretWorkerDeploymentCheck({ status, stdout = "", stderr = "" }) {
  const combined = `${stdout}\n${stderr}`.trim();
  if (status === 0) {
    try {
      const parsed = JSON.parse(stdout || "[]");
      if (Array.isArray(parsed)) {
        return { exists: parsed.length > 0, deploymentCount: parsed.length };
      }
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.deployments)) {
        return { exists: parsed.deployments.length > 0, deploymentCount: parsed.deployments.length };
      }
    } catch {
      // Non-JSON success output from Wrangler is treated as an infrastructure error.
    }
    throw new Error(`Unexpected wrangler deployments output: ${combined || "(empty)"}`);
  }

  if (AUTH_OR_INFRA_ERROR_PATTERN.test(combined)) {
    throw new Error(`Cloudflare API authentication or infrastructure check failed: ${combined}`);
  }
  if (SCRIPT_NOT_FOUND_PATTERN.test(combined)) {
    return { exists: false, deploymentCount: 0 };
  }
  throw new Error(`Unable to determine Worker deployment state: ${combined || `exit status ${status}`}`);
}

/** Classifies D1 database state from `sqlite_master` object names. */
export function classifyDatabaseObjects(objectNames) {
  const names = [...new Set(objectNames)];
  const hasD1Migrations = names.includes("d1_migrations");
  const userObjects = names.filter((name) => name !== "d1_migrations");
  return {
    hasD1Migrations,
    userObjects,
    isEmpty: !hasD1Migrations && userObjects.length === 0,
  };
}

/**
 * Determines whether the release should run normal controlled deployment,
 * one-time initial production bootstrap, or fail closed.
 */
export function determineReleaseMode({
  environment,
  apiWorkerExists,
  webWorkerExists,
  database,
  bootstrapApproved,
}) {
  if (environment === "dev") {
    if (!database.hasD1Migrations) {
      throw new Error(
        "Testing database is missing d1_migrations; refusing automatic release.",
      );
    }
    if (!apiWorkerExists && !webWorkerExists) {
      return { mode: "bootstrap", reason: "initial-testing-bootstrap" };
    }
    if (apiWorkerExists && !webWorkerExists) {
      return { mode: "bootstrap", reason: "partial-testing-bootstrap-recovery" };
    }
    if (!apiWorkerExists && webWorkerExists) {
      throw new Error(
        "Inconsistent testing state: the frontend Worker exists while the API Worker is missing; resolve manually before releasing.",
      );
    }
    return { mode: "normal", reason: "testing-initialized" };
  }

  if (!database.hasD1Migrations && database.userObjects.length > 0) {
    throw new Error(
      `Production database is not empty (found ${database.userObjects.length} objects without d1_migrations ledger); refusing automatic bootstrap to prevent overwriting existing data.`,
    );
  }

  if (apiWorkerExists && webWorkerExists && database.hasD1Migrations) {
    // Already initialized: ignore bootstrap flags and always use normal controlled release.
    return { mode: "normal", reason: "production-already-initialized" };
  }

  if (apiWorkerExists && webWorkerExists && database.isEmpty) {
    throw new Error(
      "Inconsistent production state: both Workers exist while the production database is empty (missing d1_migrations). Resolve manually before releasing.",
    );
  }

  if (!apiWorkerExists || !webWorkerExists || database.isEmpty) {
    if (!bootstrapApproved) {
      throw new Error(
        `Production is uninitialized or partially initialized (apiWorkerExists=${apiWorkerExists}, webWorkerExists=${webWorkerExists}, dbEmpty=${database.isEmpty}, hasD1Migrations=${database.hasD1Migrations}). Set GitHub secret PRODUCTION_BOOTSTRAP_APPROVED=true (with required production runtime secrets) to authorize the one-time initial production deployment.`,
      );
    }
    return {
      mode: "bootstrap",
      reason:
        !apiWorkerExists && !webWorkerExists && database.isEmpty
          ? "initial-production-bootstrap"
          : "partial-production-bootstrap-recovery",
    };
  }

  throw new Error("Unable to classify production deployment state safely.");
}

/**
 * Collects production Worker runtime secrets from the CI environment without
 * logging secret values.
 */
export function collectProductionRuntimeSecrets(env, existingSecretNames = [], environment = "production") {
  const existing = new Set(existingSecretNames);
  const secrets = {};
  const isProduction = environment === "production";

  const requiredMappings = [
    ["SESSION_PEPPER", isProduction ? env.SESSION_PEPPER_PROD || env.SESSION_PEPPER : env.SESSION_PEPPER],
    ["RELEASE_CONTROL_SECRET", env.RELEASE_CONTROL_SECRET],
  ];
  const missing = [];
  for (const [targetName, value] of requiredMappings) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) {
      secrets[targetName] = trimmed;
    } else if (!existing.has(targetName)) {
      missing.push(
        targetName === "SESSION_PEPPER"
          ? isProduction ? "SESSION_PEPPER_PROD" : "SESSION_PEPPER"
          : isProduction ? "RELEASE_CONTROL_SECRET_PROD" : "RELEASE_CONTROL_SECRET",
      );
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required production runtime secret(s) for initial bootstrap: ${missing.join(", ")}`,
    );
  }

  const optionalMappings = [
    ["MOBILE_RELEASE_UPLOAD_SECRET", env.MOBILE_RELEASE_UPLOAD_SECRET_PROD || env.MOBILE_RELEASE_UPLOAD_SECRET],
    ["BOOTSTRAP_ADMIN_EMAIL", env.BOOTSTRAP_ADMIN_EMAIL_PROD],
    ["BOOTSTRAP_ADMIN_PASSWORD", env.BOOTSTRAP_ADMIN_PASSWORD_PROD],
    ["RESEND_API_KEY", env.RESEND_API_KEY_PROD],
    ["EMAIL_FROM", env.EMAIL_FROM_PROD],
    ["GOOGLE_ROADS_API_KEY", env.GOOGLE_ROADS_API_KEY_PROD],
  ];
  for (const [targetName, value] of optionalMappings) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) secrets[targetName] = trimmed;
  }

  return secrets;
}

export function collectMissingProductionUploadSecret(env, existingSecretNames = [], environment = "production") {
  if (environment !== "production" || existingSecretNames.includes("MOBILE_RELEASE_UPLOAD_SECRET")) return {};
  const value = typeof env.MOBILE_RELEASE_UPLOAD_SECRET_PROD === "string"
    ? env.MOBILE_RELEASE_UPLOAD_SECRET_PROD.trim()
    : typeof env.MOBILE_RELEASE_UPLOAD_SECRET === "string"
      ? env.MOBILE_RELEASE_UPLOAD_SECRET.trim()
      : "";
  if (!value) throw new Error("Missing required production runtime secret: MOBILE_RELEASE_UPLOAD_SECRET_PROD");
  return { MOBILE_RELEASE_UPLOAD_SECRET: value };
}

export function requiredRuntimeSecretNames(environment) {
  return environment === "production"
    ? ["SESSION_PEPPER", "RELEASE_CONTROL_SECRET", "MOBILE_RELEASE_UPLOAD_SECRET"]
    : ["SESSION_PEPPER", "RELEASE_CONTROL_SECRET"];
}
