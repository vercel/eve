import { describe, expect, it } from "vitest";

import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import {
  activatePortableToolActor,
  wakePortableToolActor,
} from "#execution/portable-tools/actor-runner.js";
import {
  activateSubagentActor,
  deliverSubagentCall,
  type SubagentSessionDriver,
} from "#execution/portable-tools/subagent-actor.js";
import type { PortableToolHandler } from "#execution/portable-tools/types.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import {
  deleteObsoleteHistoryChunks,
  readSessionRecord,
  writeSessionRecord,
} from "#execution/session/record.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { classifyAgentRootEntry } from "#discover/filesystem.js";
import {
  defineDurableTool,
  definePlatform,
  isDurableToolDefinition,
  memory,
  store,
  vercel,
} from "#public/experimental/platform.js";

const msg = (text: string): HarnessModelMessage => ({ role: "user", content: text }) as never;

function checkpoint(history: HarnessModelMessage[]): SessionCheckpoint {
  return {
    version: SESSION_CHECKPOINT_VERSION,
    admittedDeliveryKeys: [],
    history,
    serializedContext: {},
    sessionState: {
      snapshot: {
        session: { version: 1, state: { session: { status: "idle" } } as never },
      },
      stream: { lastSeq: 0, lines: [] },
    } as never,
    sessionTimeoutMs: 60_000,
  };
}

describe("eve/experimental/platform self-hosting parity", () => {
  it("declares custom platforms, exposes vercel/memory, and survives simulated process restarts on store(kv)", async () => {
    const kv = createMemorySessionStorage({ cas: true, subscribe: true });
    const custom = definePlatform({
      deployment: () => ({
        environment: () => "production",
        deploymentId: () => "self-hosted-1",
        host: () => "agent.example.com",
        scope: () => undefined,
      }),
    });
    expect(custom.deployment).toBeDefined();
    expect(vercel.deployment).toBeDefined();
    expect(memory().actors).toBeDefined();
    const durable = defineDurableTool({
      description: "Experimental durable probe",
      inputSchema: { type: "object", properties: {} },
      background: true,
      async execute(_input, ctx) {
        await ctx.sleep(100);
        return "ok";
      },
    });
    expect(isDurableToolDefinition(durable)).toBe(true);
    expect(classifyAgentRootEntry("platform.ts", "file")).toBe("platform-module");

    const process1 = store(kv);
    const durable1 = process1.createDurableHost({
      createRuntime: (() => {
        throw new Error("unused");
      }) as never,
      subscriptions: {} as never,
    });
    expect(durable1.name).toBe("store");
    const written1 = await writeSessionRecord({
      sessionId: "sess-e2e",
      generation: 1,
      throughSeq: 1,
      open: { at: "step" },
      checkpoint: checkpoint([msg("turn 1")]),
      chunks: process1.chunks,
    });

    let externalCalls = 0;
    const deployTool: PortableToolHandler<{ version: string }, string> = async (input, ctx) => {
      const artifact = await ctx.step("build", () => {
        externalCalls += 1;
        return `build-${input.version}`;
      });
      await ctx.sleep(100);
      const approved = await ctx.ask<string>({ prompt: "Promote?" });
      return `${artifact}:${approved}`;
    };

    const pausedTool = await activatePortableToolActor({
      actors: process1.actors,
      actorId: "tool:deploy:1",
      handler: deployTool,
      initialInput: { version: "v2" },
      now: () => 1_000,
    });
    expect(pausedTool.status).toBe("suspended");
    expect(externalCalls).toBe(1);

    const subagentDriver: SubagentSessionDriver = {
      async startChildSession(input) {
        return { childSessionId: "child-e2e", output: `started:${input.prompt}` };
      },
      async sendFollowUp(input) {
        return { output: `continued:${input.childSessionId}:${input.prompt}` };
      },
      async cancelChildSession() {},
    };
    await deliverSubagentCall(process1.actors, "subagent:helper", {
      callId: "c1",
      prompt: "audit",
    });
    const sub1 = await activateSubagentActor({
      actors: process1.actors,
      actorId: "subagent:helper",
      subagentName: "helper",
      driver: subagentDriver,
    });
    expect(sub1.childSessionId).toBe("child-e2e");

    const process2 = store(kv);

    const restoredSession = await readSessionRecord({
      sessionId: "sess-e2e",
      head: written1.head,
      chunks: process2.chunks,
    });
    expect(restoredSession.checkpoint.history).toEqual([msg("turn 1")]);
    expect(restoredSession.open).toEqual({ at: "step" });

    const compacted = await writeSessionRecord({
      sessionId: "sess-e2e",
      generation: 2,
      throughSeq: 2,
      previous: written1.head,
      checkpoint: checkpoint([msg("summary(turn 1)")]),
      chunks: process2.chunks,
    });
    await deleteObsoleteHistoryChunks("sess-e2e", compacted.obsoleteChunkIds, process2.chunks);
    const afterGc = await readSessionRecord({
      sessionId: "sess-e2e",
      head: compacted.head,
      chunks: process2.chunks,
    });
    expect(afterGc.checkpoint.history).toEqual([msg("summary(turn 1)")]);

    await wakePortableToolActor(process2.actors, "tool:deploy:1", {
      kind: "sleep.fired",
      key: pausedTool.wait!.key,
    });
    const askingTool = await activatePortableToolActor({
      actors: process2.actors,
      actorId: "tool:deploy:1",
      handler: deployTool,
      now: () => 1_100,
    });
    expect(askingTool.wait?.kind).toBe("ask");

    await wakePortableToolActor(process2.actors, "tool:deploy:1", {
      kind: "ask.answered",
      key: askingTool.wait!.key,
      answer: "yes",
    });
    const finishedTool = await activatePortableToolActor({
      actors: process2.actors,
      actorId: "tool:deploy:1",
      handler: deployTool,
      now: () => 1_200,
    });
    expect(finishedTool.status).toBe("done");
    expect(finishedTool.output).toBe("build-v2:yes");
    expect(externalCalls).toBe(1);

    await deliverSubagentCall(process2.actors, "subagent:helper", {
      callId: "c2",
      prompt: "follow-up after restart",
    });
    const sub2 = await activateSubagentActor({
      actors: process2.actors,
      actorId: "subagent:helper",
      subagentName: "helper",
      driver: subagentDriver,
    });
    expect(sub2.childSessionId).toBe("child-e2e");
    expect(sub2.lastOutput).toBe("continued:child-e2e:follow-up after restart");
  });
});
