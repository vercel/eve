import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { captureLogRecords } from "#testing/log-records.js";
import { resolveLocalWorkflowWorldDataDirectory } from "#hosts/workflow/runtime/local-world-data-directory.js";
import { getRun, setWorld } from "#hosts/workflow/runtime/runtime.js";
import { encodeLine } from "#protocol/session-events/envelope.js";

import { readDevSessionEvents } from "./logs-events.js";

describe("readDevSessionEvents", () => {
  const roots: string[] = [];
  const worlds: ReturnType<typeof createWorld>[] = [];

  afterEach(async () => {
    await Promise.all(worlds.map((world) => world.close?.()));
    worlds.length = 0;
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots.length = 0;
  });

  function openWorld(root: string): ReturnType<typeof createWorld> {
    const world = createWorld({ dataDir: resolveLocalWorkflowWorldDataDirectory(root) });
    worlds.push(world);
    return world;
  }

  it("returns an empty list without creating a store when none exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-logs-events-"));
    roots.push(root);

    const events = await readDevSessionEvents(root, {
      from: new Date(0),
      to: new Date("2030-01-01T00:00:00.000Z"),
    });

    expect(events).toEqual([]);
    await expect(
      import("node:fs/promises").then(({ access }) =>
        access(resolveLocalWorkflowWorldDataDirectory(root)),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("skips runs without session streams via the listStreams prefilter", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-logs-events-"));
    roots.push(root);
    const world = openWorld(root);
    for (let index = 0; index < 6; index++) {
      await world.events.create(null, {
        eventType: "run_created",
        eventData: {
          deploymentId: "dpl_test",
          workflowName: "sessionWorkflow",
          input: [],
        },
      });
    }

    const startedAt = Date.now();
    const events = await readDevSessionEvents(root, {
      from: new Date(startedAt - 60_000),
      to: new Date(startedAt + 60_000),
    });

    expect(events).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("skips a run an eve before v27 recorded and keeps reading v27 runs", async () => {
    const logs = captureLogRecords();
    const root = await mkdtemp(join(tmpdir(), "eve-logs-events-"));
    roots.push(root);
    const world = openWorld(root);
    setWorld(world);
    const at = new Date().toISOString();
    const startRun = async (lines: readonly string[]) => {
      const created = await world.events.create(null, {
        eventType: "run_created",
        eventData: { deploymentId: "dpl_test", workflowName: "sessionWorkflow", input: [] },
      });
      const runId = created.run!.runId;
      const ops: Promise<unknown>[] = [];
      const writer = getRun(runId).getWritable<Uint8Array>({ ops }).getWriter();
      for (const line of lines) await writer.write(new TextEncoder().encode(line));
      await writer.close();
      await Promise.all(ops);
      return runId;
    };
    const legacyRunId = await startRun([
      `${JSON.stringify({ data: {}, meta: { at, id: "evt_0" }, type: "session.started" })}\n`,
      encodeLine({ at, facts: [{ data: { outcome: "failed" }, type: "session.ended" }] }),
    ]);
    const currentRunId = await startRun([
      encodeLine({ at, facts: [{ data: { deliveryId: "d0" }, type: "delivery.admitted" }] }),
    ]);

    const events = await readDevSessionEvents(root, {
      from: new Date(Date.parse(at) - 60_000),
      to: new Date(Date.parse(at) + 60_000),
    });

    expect(events).toEqual([
      {
        at,
        data: { deliveryId: "d0" },
        runId: currentRunId,
        source: "event",
        type: "delivery.admitted",
      },
    ]);
    expect(logs.records).toMatchObject([
      {
        level: "warn",
        message: expect.stringContaining(`Skipped run ${legacyRunId}`),
      },
    ]);
  });

  it("stamps and windows a progress line by its own time, falling back to the last commit line", async () => {
    const root = await mkdtemp(join(tmpdir(), "eve-logs-events-"));
    roots.push(root);
    const world = openWorld(root);
    setWorld(world);
    const base = Date.now();
    const commitAt = new Date(base).toISOString();
    const progressAt = new Date(base + 5_000).toISOString();
    const created = await world.events.create(null, {
      eventType: "run_created",
      eventData: { deploymentId: "dpl_test", workflowName: "sessionWorkflow", input: [] },
    });
    const runId = created.run!.runId;
    const ops: Promise<unknown>[] = [];
    const writer = getRun(runId).getWritable<Uint8Array>({ ops }).getWriter();
    const delta = (partId: string) => ({ data: { partId }, type: "content.delta" });
    for (const line of [
      encodeLine({
        at: commitAt,
        facts: [{ data: { deliveryId: "d0" }, type: "delivery.admitted" }],
      }),
      encodeLine({ at: progressAt, progress: delta("stamped") }),
      encodeLine({ progress: delta("legacy") }),
    ]) {
      await writer.write(new TextEncoder().encode(line));
    }
    await writer.close();
    await Promise.all(ops);

    const all = await readDevSessionEvents(root, {
      from: new Date(base - 60_000),
      to: new Date(base + 60_000),
    });
    expect(
      all.map((event) => [event.at, event.type, (event.data as { partId?: string }).partId]),
    ).toEqual([
      [commitAt, "delivery.admitted", undefined],
      [commitAt, "content.delta", "legacy"],
      [progressAt, "content.delta", "stamped"],
    ]);

    const beforeProgress = await readDevSessionEvents(root, {
      from: new Date(base - 60_000),
      to: new Date(base + 3_000),
    });
    expect(beforeProgress.map((event) => event.at)).toEqual([commitAt, commitAt]);
  });
});
