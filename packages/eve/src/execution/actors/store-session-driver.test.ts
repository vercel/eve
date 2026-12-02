import { describe, expect, it } from "vitest";
import { listApplicationModulePaths } from "#compiler/project-sources.js";
import { createAgentSourceManifest, createModuleSourceRef } from "#discover/manifest.js";
import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
} from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import { createStoreSessionDriver } from "#execution/actors/store-session-driver.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import { OPEN_TURN_SCHEMA_VERSION, type OpenTurn } from "#execution/session/open-turn.js";
import { writeSessionRecord } from "#execution/session/record.js";

describe("store session driver and platform module projection", () => {
  it("includes platformModule in listApplicationModulePaths", () => {
    const manifest = createAgentSourceManifest({
      agentId: "assistant",
      agentRoot: "/app/agent",
      appRoot: "/app",
      configModule: createModuleSourceRef({ logicalPath: "agent.ts" }),
      platformModule: createModuleSourceRef({ logicalPath: "platform.ts" }),
    });
    expect(listApplicationModulePaths(manifest)).toEqual([
      "/app/agent/agent.ts",
      "/app/agent/platform.ts",
    ]);
  });

  it("resumes an OpenTurn across a simulated restart and recovers cleanly on OpenTurn schema drift", async () => {
    const storage = createMemorySessionStorage();
    const chunks = historyChunkStoreFromStorage(storage);
    const checkpoint: SessionCheckpoint = {
      version: SESSION_CHECKPOINT_VERSION,
      sessionState: { sessionId: "sess-1" } as never,
      history: [{ role: "user", kind: "user", content: "hello" }],
      serializedContext: {},
      admittedDeliveryKeys: [],
      sessionTimeoutMs: false,
    };
    const open: OpenTurn = { at: "step" };

    const actors1 = storeActors(storage);
    await actors1.activate("sess-1", async (activation) => {
      const written = await writeSessionRecord({
        sessionId: "sess-1",
        generation: activation.generation,
        throughSeq: 1,
        checkpoint,
        open,
        chunks,
      });
      await activation.checkpoint({ state: written.head, consumedThrough: 1 });
    });

    const actors2 = storeActors(storage);
    const driver2 = createStoreSessionDriver({
      actors: actors2,
      chunks,
      anchor: { channel: "http" } as never,
      deploymentId: "self-hosted-1",
      turnHost: {
        runTurnStep: async () => {
          throw new Error("unused");
        },
        dispatchRuns: async () => ({ results: [], pending: [], stateDelta: {} }) as never,
        applyRunMessages: async () => ({ stateDelta: {} }) as never,
      },
      runSession: async ({ boot, recoveredFrom }) => ({
        startKind: boot?.start.kind,
        historyLength: boot?.history.length,
        recoveredFrom,
      }),
    });

    const resumed = await driver2.wakeSession("sess-1");
    expect(resumed.result).toEqual({
      startKind: "resume",
      historyLength: 1,
      recoveredFrom: undefined,
    });

    await actors2.activate("sess-1", async (activation) => {
      const head = activation.state as Record<string, unknown>;
      await activation.checkpoint({
        state: { ...head, openVersion: OPEN_TURN_SCHEMA_VERSION + 99 },
        consumedThrough: activation.consumedThrough,
      });
    });

    const recovered = await driver2.wakeSession("sess-1");
    expect(recovered.recoveredFrom?.kind).toBe("cancel-open-turn");
    expect(recovered.result.startKind).toBe("parked");
    expect(recovered.result.historyLength).toBe(1);
  });
});
