import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import { createRuntimeChannelRegistry } from "#hosts/runtime/channel-dispatch.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import { sessionOriginAttributes, SessionOriginHopLimitError } from "#shared/session-origin.js";

const source = {} as never;

function auth(hops: number): SessionAuthContext {
  return {
    attributes: sessionOriginAttributes({ hops, kind: "agent", principal: "agent-a" }),
    authenticator: "board",
    principalId: "agent-b",
    principalType: "agent",
  };
}

const factories: Record<
  string,
  (config: SessionRuntimeConfig) => ReturnType<typeof createWorkflowRuntime>
> = {
  createLocalRuntime: (config) => createLocalRuntime(config),
  createWorkflowRuntime: (config) => createWorkflowRuntime(config),
};

describe.each(Object.keys(factories))("%s maxOriginHops", (name) => {
  const create = factories[name]!;

  it("drops an exhausted wake at the default limit before touching the session", async () => {
    const runtime = create({ compiledArtifactsSource: source });
    await expect(
      runtime.createSession({ auth: auth(8), input: { message: "wake" } } as never),
    ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
    await expect(
      runtime.dispatchSession({
        command: { auth: auth(8), kind: "send", payload: { message: "wake" } },
        sessionId: "sess_1",
      }),
    ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
  });

  it("uses the configured limit", async () => {
    const runtime = create({ compiledArtifactsSource: source, maxOriginHops: 2 });
    await expect(
      runtime.createSession({ auth: auth(2), input: { message: "wake" } } as never),
    ).rejects.toMatchObject({ maxOriginHops: 2 });
  });

  it("rejects an invalid limit when the runtime is created", () => {
    expect(() => create({ compiledArtifactsSource: source, maxOriginHops: 0 })).toThrow(RangeError);
  });
});

describe("createRuntimeChannelRegistry maxOriginHops", () => {
  it("rejects an invalid limit when the runtime is created", () => {
    expect(() => createRuntimeChannelRegistry({}, 0)).toThrow(RangeError);
    expect(createRuntimeChannelRegistry({}, 3).maxOriginHops).toBe(3);
  });
});
