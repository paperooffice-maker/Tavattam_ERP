import { describe, expect, it } from "vitest";
import { inWorkspaceRequest } from "./erp-maintenance.service";

function makeDatabase() {
  let schemaReads = 0;
  const statements: string[] = [];
  const db = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind(..._values: unknown[]) {
          return this;
        },
        async all() {
          if (sql.includes("sqlite_schema")) {
            schemaReads += 1;
            return { results: [
              { name: "erp_restore_jobs" },
              { name: "erp_reset_jobs" },
              { name: "erp_plan_change_jobs" },
              { name: "expiring_requests" },
            ] };
          }
          return { results: [] };
        },
        async run() {
          return { meta: { changes: sql.includes("INSERT") ? 1 : 0 } };
        },
      };
    },
  } as unknown as D1Database;
  return { db, statements, get schemaReads() { return schemaReads; } };
}

describe("workspace request performance safeguards", () => {
  it("shares the positive schema capability probe across concurrent requests", async () => {
    const fixture = makeDatabase();
    let active = 0;
    let peak = 0;

    await Promise.all([
      inWorkspaceRequest(fixture.db, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
      }),
      inWorkspaceRequest(fixture.db, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
      }),
    ]);

    expect(fixture.schemaReads).toBe(1);
    expect(peak).toBe(2);
    expect(fixture.statements.filter((sql) => sql.includes("DELETE FROM erp_restore_requests WHERE expires_at")).length).toBe(0);
  });
});
