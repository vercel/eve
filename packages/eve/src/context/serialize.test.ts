import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import { ContextContainer } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { defineMountedState, defineState } from "#definitions/authoring/state.js";
import * as sessionAgentResolution from "#execution/session/session-agent-resolution.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import * as manifestLoader from "#execution/session/runtime-artifacts-source.js";

function bundledAgent(
  overrides: {
    readonly nodeId?: string;
    readonly source?: manifestLoader.RuntimeCompiledArtifactsSource;
  } = {},
) {
  return sessionAgentFromConfig(
    { id: "test-agent", model: "openai/gpt-5.4", name: "test-agent" },
    {
      compiledArtifactsSource: overrides.source ?? { kind: "bundled" },
      ...(overrides.nodeId !== undefined && { nodeId: overrides.nodeId }),
    },
  );
}

const BaseKey = new ContextKey<string>("test.deserialize.base");
const DerivedKey = new ContextKey<string>("test.deserialize.derived", {
  codec: {
    deserialize(data, ctx) {
      return `${ctx.require(BaseKey)}:${data as string}`;
    },
    serialize(value) {
      return value;
    },
  },
});

describe("deserializeContext", () => {
  it("passes the already-hydrated context into key codecs", async () => {
    const ctx = await deserializeContext({
      [BaseKey.name]: "left",
      [DerivedKey.name]: "right",
    });

    expect(ctx.require(BaseKey)).toBe("left");
    expect(ctx.require(DerivedKey)).toBe("left:right");
  });
});

describe("state layout admission", () => {
  it("rejects reserved mount names in an unmarked legacy context", async () => {
    const agent = bundledAgent();
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockResolvedValue(agent);
    try {
      new ContextKey("eve:mount.v1:extensions%2Freserved:requests");
      await expect(
        deserializeContext({
          "eve.bundle": {},
          "eve:mount.v1:extensions%2Freserved:requests": 4,
        }),
      ).rejects.toThrow("Incompatible context state layout");
    } finally {
      resolve.mockRestore();
    }
  });

  it("moves legacy extension state to the one mount that still defines it", async () => {
    const { hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const agent = bundledAgent();
    const mount = (mountId: string) =>
      ({ mountId, packageName: "@acme/crm" }) as (typeof hostMetadata.extensionMounts)[number];
    let mounts = [mount("extensions/crm")];
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockImplementation(async () => {
        for (const { mountId } of mounts) defineMountedState(mountId, "requests", () => 0);
        return agent;
      });
    const loadManifest = vi
      .spyOn(manifestLoader, "loadHostMetadata")
      .mockImplementation(async () => ({ ...hostMetadata, extensionMounts: mounts }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        "acme-crm.history": 5,
        "acme-crm.requests": 4,
      });
      expect([...restored.entries()].map(([key, value]) => [key.name, value])).toEqual([
        [SessionAgentKey.name, agent],
        ["eve:mount.v1:extensions%2Fcrm:requests", 4],
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "acme-crm.history" }),
      );
      mounts = [mount("extensions/crm"), mount("extensions/crm-eu")];
      await expect(
        deserializeContext({ "eve.bundle": {}, "acme-crm.requests": 4 }),
      ).rejects.toThrow('Incompatible context state layout for key "acme-crm.requests"');
    } finally {
      resolve.mockRestore();
      loadManifest.mockRestore();
      warn.mockRestore();
    }
  });

  it("drops removed legacy application state but refuses unknown framework state", async () => {
    const { hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const agent = bundledAgent();
    const name = "test.legacy.app-owned";
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockImplementation(async () => {
        defineState(name, () => 0);
        return agent;
      });
    const loadManifest = vi
      .spyOn(manifestLoader, "loadHostMetadata")
      .mockResolvedValue(hostMetadata);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        [name]: 4,
        "test.legacy.removed": { phase: "none" },
      });
      expect(restored.get(SessionAgentKey)).toBe(agent);
      expect([...restored.entries()].map(([key]) => key.name)).toEqual([
        SessionAgentKey.name,
        name,
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "test.legacy.removed" }),
      );
      await expect(
        deserializeContext({ "eve.bundle": {}, "eve.unmigrated": "none" }),
      ).rejects.toThrow('Incompatible context state layout for key "eve.unmigrated"');
    } finally {
      resolve.mockRestore();
      loadManifest.mockRestore();
      warn.mockRestore();
    }
  });

  it("drops an unknown application key in a current-layout checkpoint", async () => {
    const agent = bundledAgent();
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockResolvedValue(agent);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        "eve.stateLayout": 1,
        "test.renamed.app-owned": 4,
      });
      expect(restored.get(SessionAgentKey)).toBe(agent);
      expect([...restored.entries()]).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "test.renamed.app-owned" }),
      );
    } finally {
      resolve.mockRestore();
      warn.mockRestore();
    }
  });

  it("rejects unmarked reserved state even when the declaration has been removed", async () => {
    const savedName = "eve:mount.v1:extensions%2Fremoved:requests";
    new ContextKey(savedName);
    await expect(deserializeContext({ [savedName]: 4 })).rejects.toThrow(
      "Incompatible context state layout",
    );
  });

  it("keeps marked mount state in a context without a bundle", async () => {
    const name = "eve:mount.v1:extensions%2Fcrm:requests";
    const key = new ContextKey<number>(name);
    const original = new ContextContainer();
    original.set(key, 4);
    const saved = serializeContext(original);
    expect(saved["eve.stateLayout"]).toBe(1);
    expect((await deserializeContext(saved)).get(key)).toBe(4);
  });

  it("rejects an unsupported explicit layout", async () => {
    await expect(deserializeContext({ "eve.bundle": {}, "eve.stateLayout": 2 })).rejects.toThrow(
      "Incompatible context state layout",
    );
  });

  it("stamps bundle-backed context snapshots with the current layout", () => {
    const ctx = new ContextContainer();
    ctx.set(SessionAgentKey, bundledAgent());
    expect(serializeContext(ctx)["eve.stateLayout"]).toBe(1);
  });

  it("stores a compiled agent's reference under eve.bundle, as compiled sessions always have", () => {
    const source = { kind: "bundled" } as const;
    const node = new ContextContainer();
    node.set(
      SessionAgentKey,
      sessionAgentFromConfig(
        {
          id: "test-agent",
          model: "openai/gpt-5.4",
          name: "test-agent",
          subagents: { a: { description: "Sub A", model: "openai/gpt-5.4", name: "a" } },
        },
        { compiledArtifactsSource: source, nodeId: "subagents/a" },
      ),
    );
    expect(JSON.stringify(serializeContext(node))).toBe(
      '{"eve.bundle":{"nodeId":"subagents/a","source":{"kind":"bundled"}},"eve.stateLayout":1}',
    );
    const root = new ContextContainer();
    root.set(SessionAgentKey, bundledAgent({ source }));
    expect(JSON.stringify(serializeContext(root))).toBe(
      '{"eve.bundle":{"source":{"kind":"bundled"}},"eve.stateLayout":1}',
    );
  });
});

describe("serialize/deserialize error logging", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the offending key when a codec serialize throws, then rethrows", () => {
    const ThrowingKey = new ContextKey<string>("test.serialize.throwing", {
      codec: {
        deserialize: (data) => data as string,
        serialize() {
          throw new Error("codec exploded");
        },
      },
    });
    const ctx = new ContextContainer();
    ctx.set(ThrowingKey, "value");

    expect(() => serializeContext(ctx)).toThrow("codec exploded");
    const logged = errorSpy.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes("failed to serialize context key"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ key: "test.serialize.throwing" });
  });

  it("warns when a deserialized key is not registered", async () => {
    await deserializeContext({ "test.unregistered.key": "orphan" });
    const logged = warnSpy.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes("dropping unknown context key"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ key: "test.unregistered.key" });
  });
});

describe("ChannelKey codec", () => {
  it("deserializes adapters from the session agent's registry", async () => {
    const ctx = new ContextContainer();
    ctx.set(
      SessionAgentKey,
      sessionAgentFromConfig({ id: "test-agent", model: "openai/gpt-5.4", name: "test-agent" }),
    );

    const codec = ChannelKey.codec;
    if (codec === undefined) {
      throw new Error('Context key "eve.channel" is missing a codec.');
    }

    const adapter = await codec.deserialize(
      {
        kind: "http",
        state: {},
      },
      ctx,
    );

    expect(adapter).toEqual({ kind: "http", state: {} });
  });

  it("serializes only durable SessionAgentKey entries, ignoring virtual overrides", async () => {
    const { agentConfig: durableConfig } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const { agentConfig: virtualConfig } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const durableAgent = sessionAgentFromConfig(durableConfig, {
      runtimeReferenceId: "durable-agent",
    });
    const virtualAgent = sessionAgentFromConfig(virtualConfig, {
      runtimeReferenceId: "virtual-agent",
    });

    const virtualOnly = new ContextContainer();
    virtualOnly.setVirtualContext(SessionAgentKey, virtualAgent);
    expect(serializeContext(virtualOnly)).toEqual({});

    const shadowed = new ContextContainer();
    shadowed.set(SessionAgentKey, durableAgent);
    shadowed.setVirtualContext(SessionAgentKey, virtualAgent);
    expect(serializeContext(shadowed)).toEqual({
      [SessionAgentKey.name]: { id: "durable-agent", kind: "runtime" },
      "eve.stateLayout": 1,
    });
  });
});
