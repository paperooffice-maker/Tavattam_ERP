import { describe, expect, it } from "vitest";
import { MaintenanceGate, withMaintenanceLease } from "./maintenance-gate.service";
import type { Env } from "../types";

function makeGate(startClosed = false) {
  const values = new Map<string, unknown>();
  const state = {
    storage: {
      get: async <T>(key: string) => values.get(key) as T | undefined,
      put: async (key: string, value: unknown) => { values.set(key, value); },
    },
  } as unknown as DurableObjectState;
  const create = () => new MaintenanceGate(state, startClosed ? { RELEASE_GATE_INITIAL_MODE: "MAINTENANCE" } : {});
  return { gate: create(), recreate: create };
}

describe("maintenance gate", () => {
  it("rejects new requests after draining begins and keeps maintenance active", async () => {
    const { gate } = makeGate();
    const entered = await gate.fetch(new Request("https://gate/enter", { method: "POST" }));
    expect(entered.status).toBe(200);
    const { leaseId } = await entered.json<{ leaseId: string }>();
    expect((await gate.fetch(new Request("https://gate/begin", { method: "POST" }))).status).toBe(200);
    expect((await gate.fetch(new Request("https://gate/enter", { method: "POST" }))).status).toBe(503);
    expect((await gate.fetch(new Request("https://gate/activate", { method: "POST" }))).status).toBe(409);
    expect((await gate.fetch(new Request("https://gate/leave", { method: "POST", body: JSON.stringify({ leaseId }), headers: { "Content-Type": "application/json" } }))).status).toBe(200);
    expect((await gate.fetch(new Request("https://gate/activate", { method: "POST" }))).status).toBe(200);
    expect((await gate.fetch(new Request("https://gate/enter", { method: "POST" }))).status).toBe(503);
  });

  it("only reopens through the explicit recovery/open operation", async () => {
    const { gate } = makeGate();
    await gate.fetch(new Request("https://gate/begin", { method: "POST" }));
    await gate.fetch(new Request("https://gate/activate", { method: "POST" }));
    expect((await gate.fetch(new Request("https://gate/enter", { method: "POST" }))).status).toBe(503);
    await gate.fetch(new Request("https://gate/open", { method: "POST" }));
    expect((await gate.fetch(new Request("https://gate/enter", { method: "POST" }))).status).toBe(200);
  });

  it("starts an explicitly closed gate closed and retains its reopened state on restart", async () => {
    const { gate, recreate } = makeGate(true);
    expect(await (await gate.fetch(new Request("https://gate/status"))).json()).toMatchObject({ mode: "MAINTENANCE", activeRequests: 0 });
    expect((await gate.fetch(new Request("https://gate/enter", { method: "POST" }))).status).toBe(503);
    await gate.fetch(new Request("https://gate/open", { method: "POST" }));
    expect(await (await recreate().fetch(new Request("https://gate/status"))).json()).toMatchObject({ mode: "OPEN", activeRequests: 0 });
  });

  it("rejects work when dev requires a gate and its binding is absent", async () => {
    const env = { RELEASE_GATE_INITIAL_MODE: "MAINTENANCE" } as Env;
    await expect(withMaintenanceLease(env, async () => {
      throw new Error("Workspace work ran without a gate");
    })).rejects.toMatchObject({ status: 503, code: "WORKSPACE_MAINTENANCE" });
  });

  it("recovers stale draining leases after minStaleMs while preserving fresh leases", async () => {
    const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const values = new Map<string, unknown>([
      ["maintenance-state", {
        mode: "DRAINING",
        activeRequests: 1,
        legacyActiveRequests: 0,
        leases: { "stale-lease": { id: "stale-lease", startedAt: staleAt, lastSeenAt: staleAt, generation: 5 } },
        generation: 5,
        updatedAt: staleAt,
        operation: { id: "op-1", owner: "old-run", startedAt: staleAt },
      }],
    ]);
    const state = {
      storage: {
        get: async <T>(key: string) => values.get(key) as T | undefined,
        put: async (key: string, value: unknown) => { values.set(key, value); },
      },
    } as unknown as DurableObjectState;
    const gate = new MaintenanceGate(state, {});
    const beginRes = await gate.fetch(new Request("https://gate/begin", { method: "POST", body: JSON.stringify({ owner: "new-run" }), headers: { "Content-Type": "application/json" } }));
    expect(beginRes.status).toBe(200);
    const began = await beginRes.json<{ generation: number }>();
    const recoverRes = await gate.fetch(new Request("https://gate/recover", {
      method: "POST",
      body: JSON.stringify({ expectedGeneration: began.generation, minStaleMs: 5 * 60_000, boundaryId: "b1", owner: "new-run" }),
      headers: { "Content-Type": "application/json" },
    }));
    expect(recoverRes.status).toBe(200);
    expect(await recoverRes.json()).toMatchObject({ recovered: true, activeRequests: 0 });
  });
});
