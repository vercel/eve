import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import {
  LEGACY_CODE_MODE_CONTINUATION_KIND,
  legacyCodeModeContinuationDriver,
} from "#backcompat/legacy-code-mode/driver.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { sessionStorageKey } from "#hosts/fenced/session-record.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { defineResumableTool } from "#public/internal/index.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("legacyCodeModeContinuationDriver", () => {
  it("is registered in defaultContinuationDrivers() with kind code-mode", () => {
    const drivers = defaultContinuationDrivers();
    expect(drivers.some((d) => d.kind === LEGACY_CODE_MODE_CONTINUATION_KIND)).toBe(true);
    expect(legacyCodeModeContinuationDriver.kind).toBe("code-mode");
  });

  it("settles a parked legacy code-mode continuation cleanly on resume instead of throwing MissingContinuationDriverError", async () => {
    const storage = memory();
    const pause = defineResumableTool({
      description: "Parks until resumed.",
      inputSchema: z.object({}),
      onSteer: "cancel",
      resume: () => ({ done: { ok: true } }),
      start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 60_000 } }),
    });
    const scripted = createScriptedModel([
      { toolCall: { id: "c-leg", input: {}, name: "workflow" } },
      "Legacy session recovered.",
    ]);
    const sessionId = "legacy-cm-resume";
    const first = createCoreSession({
      agent: {
        defaultTools: false,
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { workflow: pause },
      },
      now: () => 1_000,
      sessionId,
      storage,
    });
    expect((await first.send("Run workflow.")).status).toBe("parked");

    const key = sessionStorageKey(sessionId);
    const raw = await storage.get(key);
    expect(raw).toBeDefined();
    const parsed = JSON.parse(raw!.value);
    const work = parsed.state[SESSION_STATE_KEYS.turnState].batches[0].work["c-leg"];
    work.phase.driver = {
      kind: LEGACY_CODE_MODE_CONTINUATION_KIND,
      onSteer: "cancel",
      state: { callId: "c-leg", toolName: "workflow" },
      version: 1,
    };
    parsed.wakeAt = 0;
    await storage.cas(key, raw!.version, JSON.stringify(parsed));

    const upgraded = createCoreSession({
      agent: {
        defaultTools: false,
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: { workflow: pause },
      },
      continuations: [legacyCodeModeContinuationDriver],
      now: () => 2_000,
      sessionId,
      storage,
    });
    const resumed = await upgraded.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Legacy session recovered.");
    upgraded.close();
  });
});
