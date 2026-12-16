import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyDatabaseObjects,
  collectProductionRuntimeSecrets,
  collectMissingProductionUploadSecret,
  requiredRuntimeSecretNames,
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
  it("bootstraps testing when D1 is initialized but both Workers are missing", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    assert.deepEqual(
      determineReleaseMode({
        environment: "dev",
        apiWorkerExists: false,
        webWorkerExists: false,
        database: migratedDb,
        bootstrapApproved: false,
      }),
      { mode: "bootstrap", reason: "initial-testing-bootstrap" },
    );
  });

  it("uses normal testing release when both Workers exist", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    assert.deepEqual(
      determineReleaseMode({
        environment: "dev",
        apiWorkerExists: true,
        webWorkerExists: true,
        database: migratedDb,
        bootstrapApproved: false,
      }),
      { mode: "normal", reason: "testing-initialized" },
    );
  });

  it("supports testing recovery when only the API Worker exists", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    assert.deepEqual(
      determineReleaseMode({
        environment: "dev",
        apiWorkerExists: true,
        webWorkerExists: false,
        database: migratedDb,
        bootstrapApproved: false,
      }),
      { mode: "bootstrap", reason: "partial-testing-bootstrap-recovery" },
    );
  });

  it("fails closed when only the frontend Worker exists", () => {
    const migratedDb = classifyDatabaseObjects(["d1_migrations", "users"]);
    assert.throws(
      () => determineReleaseMode({
        environment: "dev",
        apiWorkerExists: false,
        webWorkerExists: true,
        database: migratedDb,
        bootstrapApproved: false,
      }),
      /frontend Worker exists while the API Worker is missing/i,
    );
  });

  it("fails closed for testing databases without a migration ledger", () => {
    assert.throws(
      () => determineReleaseMode({
        environment: "dev",
        apiWorkerExists: false,
        webWorkerExists: false,
        database: classifyDatabaseObjects(["users"]),
        bootstrapApproved: false,
      }),
      /missing d1_migrations/i,
    );
  });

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

  it("maps testing secrets without requiring production bootstrap secrets", () => {
    const secrets = collectProductionRuntimeSecrets(
      { SESSION_PEPPER: "dev-pepper", RELEASE_CONTROL_SECRET: "dev-control" },
      [],
      "dev",
    );
    assert.deepEqual(secrets, {
      SESSION_PEPPER: "dev-pepper",
      RELEASE_CONTROL_SECRET: "dev-control",
    });
  });
});

describe("collectMissingProductionUploadSecret", () => {
  it("maps the protected production secret when the Worker secret is missing", () => {
    assert.deepEqual(
      collectMissingProductionUploadSecret(
        { MOBILE_RELEASE_UPLOAD_SECRET_PROD: "upload-value" },
        [],
        "production",
      ),
      { MOBILE_RELEASE_UPLOAD_SECRET: "upload-value" },
    );
  });

  it("preserves an existing Worker upload secret", () => {
    assert.deepEqual(
      collectMissingProductionUploadSecret(
        { MOBILE_RELEASE_UPLOAD_SECRET_PROD: "replacement-value" },
        ["MOBILE_RELEASE_UPLOAD_SECRET"],
        "production",
      ),
      {},
    );
  });

  it("fails closed when the production upload secret is unavailable", () => {
    assert.throws(
      () => collectMissingProductionUploadSecret({}, [], "production"),
      /MOBILE_RELEASE_UPLOAD_SECRET_PROD/,
    );
  });
});

describe("requiredRuntimeSecretNames", () => {
  it("requires only testing runtime secrets for dev", () => {
    assert.deepEqual(requiredRuntimeSecretNames("dev"), ["SESSION_PEPPER", "RELEASE_CONTROL_SECRET"]);
  });

  it("adds the upload secret requirement for production", () => {
    assert.deepEqual(requiredRuntimeSecretNames("production"), [
      "SESSION_PEPPER",
      "RELEASE_CONTROL_SECRET",
      "MOBILE_RELEASE_UPLOAD_SECRET",
    ]);
  });
});
