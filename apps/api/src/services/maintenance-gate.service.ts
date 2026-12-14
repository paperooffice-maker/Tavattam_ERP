import { ApiError } from "../lib/http";
import type { Env } from "../types";
import { measureDurableObject, measurePerformancePhase, type RequestPerformance } from "../lib/performance-instrumentation";

export type MaintenanceMode = "OPEN" | "DRAINING" | "MAINTENANCE";

type GateState = {
  mode: MaintenanceMode;
  activeRequests: number;
  legacyActiveRequests: number;
  leases: Record<string, { id: string; startedAt: string; lastSeenAt: string; generation: number }>;
  generation: number;
  updatedAt: string;
  operation?: { id: string; owner: string; startedAt: string };
  reconciliation?: { boundaryId: string; owner: string; generation: number; startedAt: string; legacyCount: number };
};

export type MobileReleaseApproval = {
  id: string;
  tokenHash: string;
  environment: "preview" | "production";
  sourceCommit: string;
  versionCode: number;
  versionName: string;
  checksum: string;
  approverId: string;
  approverEmail: string;
  physicalTestNotes?: string;
  approvedAt: string;
  expiresAt: string;
  status: "active" | "reserved" | "consumed";
  reservationId?: string;
  reservationExpiresAt?: string;
  consumedAt?: string;
};

const stateKey = "maintenance-state";
const approvalKey = (id: string) => `mobile-release-approval:${id}`;
const promotionLockKey = (environment: MobileReleaseApproval["environment"]) => `mobile-release-promotion-lock:${environment}`;
type PromotionLock = { approvalId: string; reservationId: string; expiresAt: string };

function defaultState(mode: MaintenanceMode): GateState {
  return { mode, activeRequests: 0, legacyActiveRequests: 0, leases: {}, generation: 0, updatedAt: new Date().toISOString() };
}

export class MaintenanceGate {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Pick<Env, "RELEASE_GATE_INITIAL_MODE"> = {},
  ) {}

  private async readState(): Promise<GateState> {
    const saved = await this.state.storage.get<GateState>(stateKey);
    // A new dev gate takes over from independent write protection while closed.
    // Later deployments continue to use the persisted state.
    if (!saved) return defaultState(this.env.RELEASE_GATE_INITIAL_MODE === "MAINTENANCE" ? "MAINTENANCE" : "OPEN");
    const leases = saved.leases ?? {};
    const legacyActiveRequests = saved.legacyActiveRequests ?? Math.max(0, saved.activeRequests - Object.keys(leases).length);
    return { ...saved, leases, legacyActiveRequests, activeRequests: legacyActiveRequests + Object.keys(leases).length };
  }

  private async writeState(next: GateState) {
    await this.state.storage.put(stateKey, { ...next, updatedAt: new Date().toISOString() });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const current = await this.readState();

    if (url.pathname === "/mobile-release-approval/create" && request.method === "POST") {
      const approval = await request.json<MobileReleaseApproval>();
      if (!approval.id || !approval.tokenHash || !approval.approverId || !approval.approverEmail ||
          !approval.sourceCommit || !approval.checksum || !Number.isInteger(approval.versionCode) ||
          !["preview", "production"].includes(approval.environment) || approval.status !== "active" ||
          Date.parse(approval.expiresAt) <= Date.now()) {
        return Response.json({ error: "INVALID_RELEASE_APPROVAL" }, { status: 422 });
      }
      if (await this.state.storage.get(approvalKey(approval.id))) {
        return Response.json({ error: "RELEASE_APPROVAL_EXISTS" }, { status: 409 });
      }
      await this.state.storage.put(approvalKey(approval.id), approval);
      return Response.json({ ok: true, approvalId: approval.id, expiresAt: approval.expiresAt });
    }

    if (url.pathname === "/mobile-release-approval/reserve" && request.method === "POST") {
      const input = await request.json<{ id?: string; tokenHash?: string; reservationId?: string; now?: string }>();
      const approval = input.id ? await this.state.storage.get<MobileReleaseApproval>(approvalKey(input.id)) : undefined;
      const now = Date.parse(input.now || new Date().toISOString());
      if (!approval || approval.tokenHash !== input.tokenHash || approval.status === "consumed" || Number.isNaN(now) || Date.parse(approval.expiresAt) <= now) {
        return Response.json({ error: "INVALID_RELEASE_APPROVAL" }, { status: 403 });
      }
      if (approval.status === "reserved" && Date.parse(approval.reservationExpiresAt || "") > now) {
        return Response.json({ error: "RELEASE_APPROVAL_IN_USE" }, { status: 409 });
      }
      const lockKey = promotionLockKey(approval.environment);
      const lock = await this.state.storage.get<PromotionLock>(lockKey);
      if (lock && lock.approvalId !== approval.id && Date.parse(lock.expiresAt) > now) {
        return Response.json({ error: "RELEASE_PROMOTION_IN_USE" }, { status: 409 });
      }
      const reservationExpiresAt = new Date(now + 30_000).toISOString();
      const next = { ...approval, status: "reserved" as const, reservationId: input.reservationId, reservationExpiresAt };
      await this.state.storage.put(approvalKey(approval.id), next);
      await this.state.storage.put(lockKey, { approvalId: approval.id, reservationId: input.reservationId, expiresAt: reservationExpiresAt });
      return Response.json({ ok: true, approval: next });
    }

    if (url.pathname === "/mobile-release-approval/complete" && request.method === "POST") {
      const input = await request.json<{ id?: string; reservationId?: string; now?: string }>();
      const approval = input.id ? await this.state.storage.get<MobileReleaseApproval>(approvalKey(input.id)) : undefined;
      if (!approval || approval.status !== "reserved" || approval.reservationId !== input.reservationId) {
        return Response.json({ error: "INVALID_RELEASE_RESERVATION" }, { status: 409 });
      }
      const now = Date.parse(input.now || new Date().toISOString());
      if (Number.isNaN(now) || Date.parse(approval.expiresAt) <= now ||
          Date.parse(approval.reservationExpiresAt || "") <= now) {
        return Response.json({ error: "INVALID_RELEASE_RESERVATION" }, { status: 409 });
      }
      const next = { ...approval, status: "consumed" as const, consumedAt: input.now || new Date().toISOString() };
      await this.state.storage.put(approvalKey(approval.id), next);
      const lock = await this.state.storage.get<PromotionLock>(promotionLockKey(approval.environment));
      if (lock?.approvalId === approval.id && lock.reservationId === approval.reservationId) {
        await this.state.storage.delete(promotionLockKey(approval.environment));
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/mobile-release-approval/release" && request.method === "POST") {
      const input = await request.json<{ id?: string; reservationId?: string }>();
      const approval = input.id ? await this.state.storage.get<MobileReleaseApproval>(approvalKey(input.id)) : undefined;
      if (approval?.status === "reserved" && approval.reservationId === input.reservationId) {
        await this.state.storage.put(approvalKey(approval.id), { ...approval, status: "active" as const, reservationId: undefined, reservationExpiresAt: undefined });
        const lock = await this.state.storage.get<PromotionLock>(promotionLockKey(approval.environment));
        if (lock?.approvalId === approval.id && lock.reservationId === input.reservationId) {
          await this.state.storage.delete(promotionLockKey(approval.environment));
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      return Response.json(current);
    }

    if (url.pathname === "/enter" && request.method === "POST") {
      if (current.mode !== "OPEN") return Response.json({ error: "MAINTENANCE", mode: current.mode }, { status: 503, headers: { "Retry-After": "30" } });
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const next = {
        ...current,
        leases: { ...current.leases, [id]: { id, startedAt: now, lastSeenAt: now, generation: current.generation } },
        activeRequests: current.legacyActiveRequests + Object.keys(current.leases).length + 1,
      };
      await this.writeState(next);
      return Response.json({ leaseId: id, generation: next.generation, startedAt: now });
    }

    if (url.pathname === "/leave" && request.method === "POST") {
      const input = await request.json<{ leaseId?: string }>().catch(() => ({ leaseId: undefined }));
      const leaseId = input.leaseId;
      if (leaseId && current.leases[leaseId]) {
        const leases = { ...current.leases };
        delete leases[leaseId];
        await this.writeState({ ...current, leases, activeRequests: current.legacyActiveRequests + Object.keys(leases).length });
        return Response.json({ ok: true, released: leaseId });
      }
      if (!leaseId && current.legacyActiveRequests > 0) {
        const legacyActiveRequests = current.legacyActiveRequests - 1;
        await this.writeState({ ...current, legacyActiveRequests, activeRequests: legacyActiveRequests + Object.keys(current.leases).length });
        return Response.json({ ok: true, releasedLegacy: true });
      }
      return Response.json({ ok: true, idempotent: true });
    }

    if (url.pathname === "/begin" && request.method === "POST") {
      const input = await request.json<{ owner?: string }>().catch(() => ({ owner: undefined }));
      if (current.operation && current.mode === "DRAINING" && current.operation.owner !== input.owner) {
        const now = Date.now();
        const operationAgeMs = now - Date.parse(current.operation.startedAt);
        const hasFreshLease = Object.values(current.leases).some((lease) => {
          const leaseAgeMs = now - Date.parse(lease.lastSeenAt || lease.startedAt);
          return !Number.isFinite(leaseAgeMs) || leaseAgeMs < 5 * 60_000;
        });
        if (hasFreshLease || !Number.isFinite(operationAgeMs) || operationAgeMs < 5 * 60_000) {
          return Response.json({ error: "RELEASE_IN_PROGRESS", operation: current.operation, operationAgeMs, leaseCount: Object.keys(current.leases).length }, { status: 409 });
        }
      }
      const next = {
        ...current,
        mode: "DRAINING" as const,
        generation: current.generation + 1,
        operation: { id: crypto.randomUUID(), owner: input.owner || "unowned-release", startedAt: new Date().toISOString() },
        reconciliation: undefined,
      };
      await this.writeState(next);
      return Response.json(next);
    }

    if ((url.pathname === "/reconcile" || url.pathname === "/recover") && request.method === "POST") {
      const input = await request.json<{ expectedGeneration?: number; minStaleMs?: number; boundaryId?: string; owner?: string }>().catch(() => ({ expectedGeneration: undefined, minStaleMs: undefined, boundaryId: undefined, owner: undefined }));
      const minStaleMs = Number.isFinite(input.minStaleMs) ? Math.max(60_000, Number(input.minStaleMs)) : 60_000;
      const now = Date.now();
      const staleLeaseIds = Object.entries(current.leases)
        .filter(([, lease]) => {
          const ageMs = now - Date.parse(lease.lastSeenAt || lease.startedAt);
          return Number.isFinite(ageMs) && ageMs >= minStaleMs;
        })
        .map(([id]) => id);
      if (current.mode === "DRAINING" && staleLeaseIds.length > 0 && input.expectedGeneration === current.generation) {
        const leases = { ...current.leases };
        for (const id of staleLeaseIds) delete leases[id];
        const next = {
          ...current,
          leases,
          activeRequests: current.legacyActiveRequests + Object.keys(leases).length,
        };
        await this.writeState(next);
        return Response.json({ ok: true, recovered: true, recoveredActiveRequests: staleLeaseIds.length, ...next });
      }
      if (current.mode !== "DRAINING" || current.legacyActiveRequests <= 0 || Object.keys(current.leases).length > 0) {
        return Response.json({ error: "NO_RECONCILABLE_LEGACY_LEASES", mode: current.mode, activeRequests: current.activeRequests, legacyActiveRequests: current.legacyActiveRequests, leaseCount: Object.keys(current.leases).length }, { status: 409 });
      }
      if (input.expectedGeneration !== current.generation || !input.boundaryId) {
        return Response.json({ error: "RECONCILIATION_BOUNDARY_MISMATCH", generation: current.generation, activeRequests: current.activeRequests }, { status: 409 });
      }
      const existing = current.reconciliation;
      const reconciliation = existing?.boundaryId === input.boundaryId
        ? existing
        : { boundaryId: input.boundaryId, owner: input.owner || "emergency-recovery", generation: current.generation, startedAt: new Date(now).toISOString(), legacyCount: current.legacyActiveRequests };
      if (!existing || existing.boundaryId !== input.boundaryId) {
        await this.writeState({ ...current, reconciliation });
        return Response.json({ ok: false, graceStarted: true, reconciliation, activeRequests: current.activeRequests }, { status: 202 });
      }
      const graceMs = now - Date.parse(reconciliation.startedAt);
      if (graceMs < minStaleMs || reconciliation.legacyCount !== current.legacyActiveRequests) {
        return Response.json({ ok: false, graceActive: true, graceMs, activeRequests: current.activeRequests, legacyActiveRequests: current.legacyActiveRequests }, { status: 202 });
      }
      const next = { ...current, legacyActiveRequests: 0, activeRequests: Object.keys(current.leases).length, reconciliation: undefined };
      await this.writeState(next);
      return Response.json({ ok: true, recoveredLegacyRequests: reconciliation.legacyCount, graceMs, ...next });
    }

    if (url.pathname === "/activate" && request.method === "POST") {
      if (current.activeRequests > 0) return Response.json({ error: "ACTIVE_REQUESTS", activeRequests: current.activeRequests }, { status: 409 });
      const next = { ...current, mode: "MAINTENANCE" as const };
      await this.writeState(next);
      return Response.json(next);
    }

    if (url.pathname === "/open" && request.method === "POST") {
      if (current.activeRequests > 0) return Response.json({ error: "ACTIVE_REQUESTS", activeRequests: current.activeRequests }, { status: 409 });
      const next = { ...current, mode: "OPEN" as const, operation: undefined, reconciliation: undefined };
      await this.writeState(next);
      return Response.json(next);
    }

    return new Response("Not found", { status: 404 });
  }
}

function gateStub(env: Env) {
  if (!env.MAINTENANCE_GATE) return undefined;
  return env.MAINTENANCE_GATE.get(env.MAINTENANCE_GATE.idFromName("erp-workspace"));
}

async function callGate(env: Env, path: string, body?: unknown, performanceState?: RequestPerformance) {
  const stub = gateStub(env);
  if (!stub) return undefined;
  let response: Response;
  try {
    response = await measureDurableObject(performanceState, () => stub.fetch(`https://maintenance-gate${path}`, { method: "POST", ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) }));
  } catch {
    throw new ApiError(503, "WORKSPACE_MAINTENANCE", "The workspace maintenance controller is temporarily unavailable.");
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new ApiError(response.status === 409 ? 409 : 503, body.error === "ACTIVE_REQUESTS" ? "WORKSPACE_DRAINING" : "WORKSPACE_MAINTENANCE", "The workspace is temporarily closed for a controlled release.");
  }
  return response;
}

function approvalStub(env: Env) {
  if (!env.MAINTENANCE_GATE) return undefined;
  return env.MAINTENANCE_GATE.get(env.MAINTENANCE_GATE.idFromName("erp-workspace"));
}

async function callApproval(env: Env, path: string, body: unknown) {
  const stub = approvalStub(env);
  if (!stub) throw new ApiError(503, "MAINTENANCE_GATE_UNAVAILABLE", "The release approval controller is not configured.");
  const response = await stub.fetch(`https://maintenance-gate${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({})) as { error?: string };
  const status = ([400, 401, 403, 404, 409, 422, 429, 500, 502, 503] as const).includes(response.status as never)
    ? response.status as 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503
    : 503;
  if (!response.ok) throw new ApiError(status, payload.error || "RELEASE_APPROVAL_REJECTED", "The release approval is invalid or unavailable.");
  return payload;
}

export async function createMobileReleaseApproval(env: Env, approval: MobileReleaseApproval) {
  return callApproval(env, "/mobile-release-approval/create", approval);
}

export async function reserveMobileReleaseApproval(env: Env, input: { id: string; tokenHash: string; reservationId: string }) {
  return callApproval(env, "/mobile-release-approval/reserve", { ...input, now: new Date().toISOString() });
}

export async function completeMobileReleaseApproval(env: Env, input: { id: string; reservationId: string }) {
  return callApproval(env, "/mobile-release-approval/complete", { ...input, now: new Date().toISOString() });
}

export async function releaseMobileReleaseApproval(env: Env, input: { id: string; reservationId: string }) {
  return callApproval(env, "/mobile-release-approval/release", input);
}

export async function withMaintenanceLease<T>(env: Env, work: () => Promise<T>, performanceState?: RequestPerformance): Promise<T> {
  if (!gateStub(env)) {
    if (env.RELEASE_GATE_INITIAL_MODE === "MAINTENANCE") {
      throw new ApiError(503, "WORKSPACE_MAINTENANCE", "The workspace maintenance controller is not configured.");
    }
    return work();
  }
  const leaseResponse = await measurePerformancePhase(performanceState, "maintenance_admission", () => callGate(env, "/enter", undefined, performanceState));
  const lease = await leaseResponse?.json<{ leaseId?: string }>();
  try {
    return await work();
  } finally {
    await measurePerformancePhase(performanceState, "maintenance_release", () => callGate(env, "/leave", { leaseId: lease?.leaseId }, performanceState)).catch(() => undefined);
  }
}

export async function controlMaintenance(env: Env, action: "begin" | "activate" | "open" | "status" | "recover" | "reconcile", input?: { expectedGeneration?: number; minStaleMs?: number; boundaryId?: string; owner?: string }) {
  const stub = gateStub(env);
  if (!stub) throw new ApiError(503, "MAINTENANCE_GATE_UNAVAILABLE", "The maintenance controller is not configured.");
  const isStatus = action === "status";
  const response = await stub.fetch(`https://maintenance-gate/${action}`, {
    method: isStatus ? "GET" : "POST",
    ...(!isStatus && input ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) } : {}),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status === 409 ? 409 : 503, "MAINTENANCE_GATE_REJECTED", "The maintenance controller rejected the requested state change.");
  return body;
}
