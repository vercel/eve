import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaimPoolConstructor } from "./schedule-tick-claim.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("nominalScheduleTick", () => {
  it.each([
    { firedAt: "2026-12-17T10:05:00.000Z", label: "on time" },
    { firedAt: "2026-12-17T10:05:01.500Z", label: "late" },
    { firedAt: "2026-12-17T10:05:56.000Z", label: "seconds before the next tick" },
    { firedAt: "2026-12-17T10:05:59.999Z", label: "1 ms before the next tick" },
  ])("keys a tick fired $label on the cron's scheduled time", async ({ firedAt }) => {
    const { nominalScheduleTick } = await import("./schedule-tick-claim.js");

    expect(nominalScheduleTick("* * * * *", undefined, Date.parse(firedAt)).toISOString()).toBe(
      "2026-12-17T10:05:00.000Z",
    );
  });

  it("reads the cron in the schedule's timezone", async () => {
    const { nominalScheduleTick } = await import("./schedule-tick-claim.js");

    expect(
      nominalScheduleTick(
        "0 9 * * *",
        "America/Los_Angeles",
        Date.parse("2026-12-17T17:00:00.000Z"),
      ).toISOString(),
    ).toBe("2026-12-17T17:00:00.000Z");
  });
});

function createDatabase(options: { code?: string; failEnsure?: number } = {}) {
  const claims = new Set<string>();
  const statements: string[] = [];
  let failEnsure = options.failEnsure ?? 0;
  const configs: unknown[] = [];
  const Pool = class {
    constructor(config: unknown) {
      configs.push(config);
    }
    on() {}
    async end() {}
    async query(text: string, values: readonly unknown[] = []) {
      if (text.startsWith("DO $$")) {
        statements.push("ensure");
        if (failEnsure > 0) {
          failEnsure -= 1;
          throw Object.assign(new Error("ensure failed"), { code: options.code });
        }
        return { rows: [] };
      }
      statements.push("claim");
      const key = JSON.stringify(values);
      if (claims.has(key)) return { rows: [{ claimed: 0 }] };
      claims.add(key);
      return { rows: [{ claimed: 1 }] };
    }
  } satisfies ClaimPoolConstructor;
  return { claims, configs, Pool, statements };
}

const CLAIM = {
  agent: "ops",
  cron: "* * * * *",
  firedAt: Date.parse("2026-12-17T10:05:00.000Z"),
  schedule: "digest",
};

async function freshProcess() {
  vi.resetModules();
  return await import("./schedule-tick-claim.js");
}

describe("claimScheduleTick", () => {
  it("lets exactly one process claim each tick, keyed on the job prefix, agent, schedule, and tick", async () => {
    vi.stubEnv("WORKFLOW_POSTGRES_JOB_PREFIX", "billing_");
    vi.stubEnv("WORKFLOW_POSTGRES_URL", "postgres://eve@db/world");
    const database = createDatabase();
    const claim = { agent: "ops", cron: "* * * * *", Pool: database.Pool, schedule: "digest" };
    const a = await freshProcess();
    const b = await freshProcess();

    const at = (time: string) => ({ ...claim, firedAt: Date.parse(`2026-12-17T${time}Z`) });
    const first = await a.claimScheduleTick(at("10:05:00.004"));
    const second = await b.claimScheduleTick(at("10:05:56.000"));
    const third = await b.claimScheduleTick(at("10:06:00.001"));
    const fourth = await a.claimScheduleTick(at("10:06:00.000"));

    expect([first, second, third, fourth]).toEqual([
      { claimed: true, tick: new Date("2026-12-17T10:05:00.000Z") },
      { claimed: false, tick: new Date("2026-12-17T10:05:00.000Z") },
      { claimed: true, tick: new Date("2026-12-17T10:06:00.000Z") },
      { claimed: false, tick: new Date("2026-12-17T10:06:00.000Z") },
    ]);
    expect([...database.claims]).toEqual([
      JSON.stringify(["billing_", "ops", "digest", "2026-12-17T10:05:00.000Z"]),
      JSON.stringify(["billing_", "ops", "digest", "2026-12-17T10:06:00.000Z"]),
    ]);
    expect(database.statements).toEqual(["ensure", "claim", "ensure", "claim", "claim", "claim"]);
    expect(database.configs).toEqual([
      expect.objectContaining({ connectionString: "postgres://eve@db/world" }),
      expect.objectContaining({ connectionString: "postgres://eve@db/world" }),
    ]);
  });

  it("keeps schedules of different agents and job prefixes apart", async () => {
    const database = createDatabase();
    const { claimScheduleTick } = await freshProcess();
    const claim = { ...CLAIM, Pool: database.Pool };

    const ops = await claimScheduleTick(claim);
    const sales = await claimScheduleTick({ ...claim, agent: "sales" });
    vi.stubEnv("WORKFLOW_POSTGRES_JOB_PREFIX", "billing_");
    const billing = await claimScheduleTick(claim);

    expect([ops.claimed, sales.claimed, billing.claimed]).toEqual([true, true, true]);
  });

  it("fails the tick with the database error and retries creating the table on the next tick", async () => {
    const database = createDatabase({ failEnsure: 1 });
    const { claimScheduleTick } = await freshProcess();
    const claim = { ...CLAIM, Pool: database.Pool };

    await expect(claimScheduleTick(claim)).rejects.toThrow(
      `Couldn't claim the 2026-12-17T10:05:00.000Z tick of schedule "digest" in eve.schedule_ticks, so this process skipped it: ensure failed.`,
    );
    await expect(claimScheduleTick(claim)).resolves.toMatchObject({ claimed: true });
    expect(database.statements).toEqual(["ensure", "ensure", "claim"]);
  });

  it("fires every tick and warns once when the database role can't create the table", async () => {
    const database = createDatabase({ code: "42501", failEnsure: 2 });
    const { claimScheduleTick } = await freshProcess();
    const { captureLogRecords } = await import("#testing/log-records.js");
    const { records } = captureLogRecords();
    const claim = { ...CLAIM, Pool: database.Pool };

    await expect(claimScheduleTick(claim)).resolves.toMatchObject({ claimed: true });
    await expect(claimScheduleTick(claim)).resolves.toMatchObject({ claimed: true });

    expect(records.filter((record) => record.level === "warn")).toHaveLength(1);
    expect(database.claims.size).toBe(0);
  });
});
