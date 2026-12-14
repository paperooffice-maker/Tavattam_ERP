import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyDatabaseObjects,
  collectProductionRuntimeSecrets,
  determineReleaseMode,
  interpretWorkerDeploymentCheck,
} from "../scripts/release-state.mjs";

describe("interpretWorkerDeploymentCheck", () => {
  it("detects existing Worker deployments", () => {
    const result = interpretWorkerDeploymentCheck({
      status: 0,
      stdout: JSON.stringify([{ id: "dep-1" }]),
    });
    assert.deepEqual(result, { exists: true, deploymentCount: 1 });
  });

  it("detects genuinely missing Cloudflare Workers", () => {
    const result = interpretWorkerDeploymentCheck({
      status: 1,
      stderr: "ERROR [code: 10007] This worker does not exist on your account.",
    });
    assert.deepEqual(result, { exists: false, deploymentCount: 0 });
  });

  it("refuses to treat auth, network, or arbitrary HTTP 404 errors as uninitialized", () => {
    assert.throws(
      () =>
        interpretWorkerDeploymentCheck({
          status: 1,
          stderr: "Authentication error [code: 10000]",
        }),
      /authentication or infrastructure/i,
    );
    assert.throws(
      () =>
        interpretWorkerDeploymentCheck({
          status: 1,
          stderr: "HTTP 404 Not Found from proxy",
        }),
      /Unable to determine Worker deployment state/i,
    );
  });
});

describe("determineReleaseMode", () => {
  it("requires explicit bootstrap approval for initial empty production deployment", () => {
    const emptyDb = classifyDatabaseObjects([]);
    assert.throws(
      () =>
        determineReleaseMode({
          environment: "production",
          apiWorkerExists: false,
          webWorkerExists: false,
          database: emptyDb,
          bootstrapApproved: false,
        }),
      /PRODUCTION_BOOTSTRAP_APPROVED=true/,
    );

    const allowed = determineReleaseMode({
      environment: "production",
      apiWorkerExists: false,
      webWorkerExists: false,
      database: emptyDb,
      bootstrapApproved: true,
    });
    assert.deepEqual(allowed, { mode: "bootstrap", reason: "initial-production-bootstrap" });
  });

  it("refuses to overwrite a non-empty database missing d1_migrations", () => {
    const legacyDb = classifyDatabaseObjects(["users", "projects"]);
    assert.throws(
      () =>
        determineReleaseMode({
          environment: "production",
          apiWorkerExists: false,
          webWorkerExists: false,
          database: legacyDb,
          bootstrapApproved: true,
        }),
      /not empty.*without d1_migrations/i,
    );
  });

  it("supports recoverable partial initialization when approved", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    const partial = determineReleaseMode({
      environment: "production",
      apiWorkerExists: true,
      webWorkerExists: false,
      database: migratedDb,
      bootstrapApproved: true,
    });
    assert.deepEqual(partial, {
      mode: "bootstrap",
      reason: "partial-production-bootstrap-recovery",
    });
  });

  it("prevents repeated bootstrap after production is initialized", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    const steady = determineReleaseMode({
      environment: "production",
      apiWorkerExists: true,
      webWorkerExists: true,
      database: migratedDb,
      bootstrapApproved: true,
    });
    assert.deepEqual(steady, {
      mode: "normal",
      reason: "production-already-initialized",
    });
  });
});

describe("collectProductionRuntimeSecrets", () => {
  it("requires SESSION_PEPPER_PROD and RELEASE_CONTROL_SECRET when missing", () => {
    assert.throws(
      () => collectProductionRuntimeSecrets({}, []),
      /SESSION_PEPPER_PROD.*RELEASE_CONTROL_SECRET_PROD/,
    );
  });

  it("collects required and optional secrets when provided", () => {
    const secrets = collectProductionRuntimeSecrets(
      {
        SESSION_PEPPER_PROD: "pepper-value",
        RELEASE_CONTROL_SECRET: "control-value",
        MOBILE_RELEASE_UPLOAD_SECRET_PROD: "upload-value",
        RESEND_API_KEY_PROD: "   ",
      },
      [],
    );
    assert.deepEqual(secrets, {
      SESSION_PEPPER: "pepper-value",
      RELEASE_CONTROL_SECRET: "control-value",
      MOBILE_RELEASE_UPLOAD_SECRET: "upload-value",
    });
  });
});
