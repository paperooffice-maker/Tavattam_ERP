import { Hono } from "hono";
import { ApiError } from "../lib/http";
import { randomToken, sha256 } from "../lib/crypto";
import { requireRole } from "../middleware/auth";
import { createMobileReleaseApproval } from "../services/maintenance-gate.service";
import type { AppBindings } from "../types";
import { getMinimumMobileVersionCode, matchesArtifactChecksum, promoteStagedMobileRelease } from "./mobile-version";

function expectedPackageId(env: AppBindings["Bindings"]) {
  return env.ENVIRONMENT === "production" ? "com.go2clients.construction" : "com.go2clients.construction.dev";
}
const approvalRoutes = new Hono<AppBindings>();

approvalRoutes.use("/*", requireRole("SUPER_ADMIN"));

type ReleaseApprovalBody = {
  versionCode?: number | string;
  versionName?: string;
  sourceCommit?: string;
  checksum?: string;
  environment?: string;
  physicalTestConfirmation?: boolean;
  physicalTestNotes?: string;
  enforceMinimumVersion?: boolean;
  minVersionCode?: number | string;
};

async function issueVerifiedApproval(
  env: AppBindings["Bindings"],
  user: { id: string; email: string },
  body: ReleaseApprovalBody,
) {
  if (!env.DOCUMENTS) throw new ApiError(503, "STORAGE_UNAVAILABLE", "Release storage is not configured");

  const versionCode = Number(body.versionCode);
  const versionName = String(body.versionName || "").trim();
  const sourceCommit = String(body.sourceCommit || "").trim().toLowerCase();
  const checksum = String(body.checksum || "").trim().toLowerCase();
  const expectedEnvironment = env.ENVIRONMENT === "production" ? "production" : "preview";

  if (!Number.isInteger(versionCode) || versionCode < 1 || !versionName ||
      !/^[0-9a-f]{7,64}$/.test(sourceCommit) || !/^[0-9a-f]{64}$/.test(checksum) ||
      body.environment !== expectedEnvironment || body.physicalTestConfirmation !== true) {
    throw new ApiError(422, "INVALID_RELEASE_APPROVAL", "Approval must explicitly confirm the matching environment, artifact and physical test");
  }

  const manifestObject = await env.DOCUMENTS.get(`releases/mobile/staging-v${versionCode}.json`);
  const artifact = await env.DOCUMENTS.get(`releases/mobile/g2c-construction-v${versionCode}.apk`);
  if (!manifestObject || !artifact) throw new ApiError(409, "RELEASE_NOT_STAGED", "The exact APK artifact must be staged before approval");

  const manifest = await manifestObject.json<{
    packageId?: string;
    versionCode?: number;
    versionName?: string;
    checksum?: string;
    sourceCommit?: string;
    releaseEnvironment?: string;
    sizeBytes?: number;
    certFingerprint?: string;
    releaseNotes?: string;
  }>();
  if (manifest.packageId !== expectedPackageId(env) || manifest.versionCode !== versionCode ||
      manifest.versionName !== versionName || manifest.checksum?.toLowerCase() !== checksum ||
      manifest.sourceCommit?.toLowerCase() !== sourceCommit || manifest.releaseEnvironment !== expectedEnvironment ||
      (typeof manifest.sizeBytes === "number" && manifest.sizeBytes !== artifact.size)) {
    throw new ApiError(403, "RELEASE_APPROVAL_MISMATCH", "Approval fields do not match the staged artifact");
  }

  // Approval must be bound to the bytes that were staged, not just to a
  // caller-supplied manifest. This also detects an APK replaced after staging.
  if (!(await matchesArtifactChecksum(await artifact.arrayBuffer(), checksum))) {
    throw new ApiError(409, "RELEASE_ARTIFACT_CHANGED", "The staged APK bytes no longer match its checksum");
  }

  const approvalId = crypto.randomUUID();
  const approvalToken = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
  await createMobileReleaseApproval(env, {
    id: approvalId,
    tokenHash: await sha256(approvalToken),
    environment: expectedEnvironment,
    sourceCommit,
    versionCode,
    versionName,
    checksum,
    approverId: user.id,
    approverEmail: user.email,
    physicalTestNotes: String(body.physicalTestNotes || "").trim().slice(0, 2000),
    approvedAt: now.toISOString(),
    expiresAt,
    status: "active",
  });

  return {
    approvalId,
    approvalToken,
    expectedEnvironment,
    versionCode,
    versionName,
    sourceCommit,
    checksum,
    manifest,
    approvedAt: now.toISOString(),
    expiresAt,
  };
}

approvalRoutes.get("/staged", async (context) => {
  const env = context.env;
  if (!env.DOCUMENTS) throw new ApiError(503, "STORAGE_UNAVAILABLE", "Release storage is not configured");

  const expectedEnvironment = env.ENVIRONMENT === "production" ? "production" : "preview";
  const expectedPkg = expectedPackageId(env);
  const [listed, metaObj, minVersionCode] = await Promise.all([
    env.DOCUMENTS.list({ prefix: "releases/mobile/staging-v" }),
    env.DOCUMENTS.get("releases/mobile/metadata.json"),
    getMinimumMobileVersionCode(env),
  ]);

  let published: Record<string, unknown> | null = null;
  if (metaObj) {
    try { published = JSON.parse(await metaObj.text()) as Record<string, unknown>; } catch { published = null; }
  }

  const staged: Array<Record<string, unknown>> = [];
  for (const obj of listed.objects) {
    if (!obj.key.endsWith(".json")) continue;
    const item = await env.DOCUMENTS.get(obj.key);
    if (!item) continue;
    try {
      const parsed = JSON.parse(await item.text()) as Record<string, unknown>;
      if (parsed.releaseEnvironment === expectedEnvironment && parsed.packageId === expectedPkg) {
        staged.push(parsed);
      }
    } catch { /* skip malformed manifest */ }
  }
  staged.sort((a, b) => Number(b.versionCode ?? 0) - Number(a.versionCode ?? 0));

  return context.json({
    environment: expectedEnvironment,
    packageId: expectedPkg,
    minVersionCode,
    published,
    staged,
  });
});

approvalRoutes.post("/approve", async (context) => {
  const body = await context.req.json<ReleaseApprovalBody>();
  const issued = await issueVerifiedApproval(context.env, context.get("user"), body);

  return context.json({
    ok: true,
    approvalId: issued.approvalId,
    approvalToken: issued.approvalToken,
    environment: issued.expectedEnvironment,
    versionCode: issued.versionCode,
    versionName: issued.versionName,
    sourceCommit: issued.sourceCommit,
    checksum: issued.checksum,
    approvedAt: issued.approvedAt,
    expiresAt: issued.expiresAt,
    message: "One-time approval issued. Keep the token private; it expires in 10 minutes and cannot be reused.",
  });
});

approvalRoutes.post("/promote", async (context) => {
  const body = await context.req.json<ReleaseApprovalBody>();
  const user = context.get("user");
  const issued = await issueVerifiedApproval(context.env, user, body);

  const promoted = await promoteStagedMobileRelease(context.env, {
    versionCode: issued.versionCode,
    versionName: issued.versionName,
    packageId: expectedPackageId(context.env),
    certFingerprint: issued.manifest.certFingerprint,
    releaseNotes: issued.manifest.releaseNotes,
    approvalCommit: issued.sourceCommit,
    approvalEnvironment: issued.expectedEnvironment,
    approvalChecksum: issued.checksum,
    approvalId: issued.approvalId,
    approvalToken: issued.approvalToken,
    enforceMinimumVersion: body.enforceMinimumVersion,
    minVersionCode: body.minVersionCode,
  });

  return context.json({
    ...promoted,
    approvalId: issued.approvalId,
    approvedBy: user.email,
    approvedAt: issued.approvedAt,
    environment: issued.expectedEnvironment,
    sourceCommit: issued.sourceCommit,
  });
});

export { approvalRoutes as mobileReleaseApprovalRoutes };
