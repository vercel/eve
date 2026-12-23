import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CHANNEL_SENTINEL,
  getChannelInstrumentationKind,
  isCompiledChannel,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import { defineChannel, disableRoute } from "#definitions/authoring/channel.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineParentSandbox, defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineDynamic } from "#dynamic/definition.js";
import { normalizeHookHandlers } from "#internal/authored-definition/hook.js";
import { defineMemory } from "#memory/index.js";
import {
  assertScheduleCollectionNameAvailable,
  deriveMemorySlot,
  ResolveAgentError,
  resolveChannelValue,
  resolveConnectionValue,
  resolveDynamicConnectionValue,
  resolveDynamicSourceFromValue,
  resolveInstructionsValue,
  resolveMemoryValue,
  resolveRemoteAgentValue,
  resolveSandboxNamespace,
  resolveScheduleCollectionValues,
  resolveScheduleValue,
  resolveSkillValue,
  resolveToolValue,
} from "#compiler/resolve/values.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import type { AgentSourceOwner } from "#shared/agent-source.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { disableTool } from "#tools/definition.js";
import { webSearch } from "#tools/provided/web-search.js";

const APP_OWNER: AgentSourceOwner = { kind: "application" };

function moduleRef(logicalPath: string, exportName?: string): ModuleSourceRef {
  return {
    ...(exportName !== undefined && { exportName }),
    logicalPath,
    sourceId: logicalPath,
    sourceKind: "module",
  };
}

class CustomAdapter {
  readonly kind: string;
  readonly tag = "custom-proto";

  constructor(kind: string) {
    this.kind = kind;
  }

  describe(): string {
    return `${this.kind}:${this.tag}`;
  }
}

function createCompiledChannel(
  adapter: CompiledChannel["adapter"],
  path = "/hooks/slack",
): CompiledChannel {
  return {
    __kind: CHANNEL_SENTINEL,
    adapter,
    routes: [
      {
        handler: async () => new Response("ok"),
        method: "POST",
        path,
      },
    ],
  };
}

function createFakeSandboxEnvironment() {
  return defineSandboxProvider({
    environment: () => ({
      onSessionEnd: async () => {},
      prepare: async () => null,
      resume: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
    }),
    name: "test-sandbox",
  }).environment();
}

describe("normalizeHookHandlers", () => {
  it.each(["turn.setled", "made.up.name", "committed", "toString"])(
    "rejects unknown event key %s alongside valid handlers",
    (unknownKey) => {
      expect(() =>
        normalizeHookHandlers(
          {
            events: {
              "session.started": () => undefined,
              [unknownKey]: () => undefined,
            },
          },
          { exportName: "default", logicalPath: "agent/hooks/audit.ts" },
        ),
      ).toThrow(`Hook "agent/hooks/audit.ts" handles unknown event "${unknownKey}".`);
    },
  );

  it("rejects an unknown event key even when its handler is undefined", () => {
    expect(() =>
      normalizeHookHandlers(
        {
          events: {
            "session.started": undefined,
            "turn.setled": undefined,
          },
        },
        { exportName: "default", logicalPath: "agent/hooks/audit.ts" },
      ),
    ).toThrow('Hook "agent/hooks/audit.ts" handles unknown event "turn.setled".');
  });
});

describe("resolveChannelValue", () => {
  it("clones the adapter instead of mutating the authored channel singleton across repeated resolutions", () => {
    const adapter = new CustomAdapter("slack");
    const channel = createCompiledChannel(adapter, "/hooks/slack-immutability");
    const source = moduleRef("channels/slack.ts");

    const first = resolveChannelValue(source, channel);
    const second = resolveChannelValue(source, channel);

    expect(first.kind).toBe("channel");
    expect(second.kind).toBe("channel");
    if (first.kind !== "channel" || second.kind !== "channel") throw new Error("unreachable");

    expect(adapter.kind).toBe("slack");
    expect(first.descriptors[0]?.adapterKind).toBe("slack");
    expect(second.descriptors[0]?.adapterKind).toBe("slack");

    const resolvedFirst = [...first.resolved.values()][0]!;
    expect(resolvedFirst.adapter).not.toBe(adapter);
    expect(resolvedFirst.adapter?.kind).toBe("channel:slack");
    expect(resolvedFirst.adapter).toBeInstanceOf(CustomAdapter);
    expect((resolvedFirst.adapter as CustomAdapter).describe()).toBe("channel:slack:custom-proto");
  });

  it("resolves deeply frozen channel objects without throwing and records instrumentation kind", () => {
    const adapter = Object.freeze({ kind: "teams" });
    const channel = Object.freeze(createCompiledChannel(adapter, "/hooks/frozen-teams-channel"));
    const source = moduleRef("channels/teams.ts");

    const result = resolveChannelValue(source, channel);
    expect(result.kind).toBe("channel");
    if (result.kind !== "channel") throw new Error("unreachable");

    expect(adapter.kind).toBe("teams");
    expect(result.descriptors[0]?.adapterKind).toBe("teams");
    expect([...result.resolved.values()][0]?.adapter?.kind).toBe("channel:teams");
    expect(getChannelInstrumentationKind(channel)).toBe("channel:teams");
  });

  it("keeps HTTP adapters unchanged when resolving channel routes", () => {
    const channel = defineChannel({
      routes: [
        {
          handler: async () => new Response("ok"),
          method: "GET",
          path: "/hooks/http-only",
        },
      ],
    });
    const result = resolveChannelValue(moduleRef("channels/http.ts"), channel);
    expect(result.kind).toBe("channel");
    if (result.kind !== "channel") throw new Error("unreachable");

    const resolved = [...result.resolved.values()][0]!;
    expect(resolved.adapter?.kind).toBe(HTTP_ADAPTER_KIND);
    expect(isCompiledChannel(channel) && resolved.adapter === channel.adapter).toBe(true);
  });

  it("returns disabled for disableRoute() sentinels", () => {
    expect(resolveChannelValue(moduleRef("channels/home.ts"), disableRoute())).toEqual({
      kind: "disabled",
      name: "home",
    });
  });

  it("rejects channel route handlers stamped with a workflow function id", () => {
    const handler = Object.assign(async () => new Response("ok"), {
      workflowId: "wf//channels/bad.ts//handler",
    });
    const channel = defineChannel({
      routes: [{ handler, method: "POST", path: "/hooks/workflow-bad" }],
    });

    expect(() => resolveChannelValue(moduleRef("channels/bad.ts"), channel)).toThrow(
      /channels\/bad\.ts \(POST \/hooks\/workflow-bad\)/,
    );
  });
});

describe("resolveToolValue", () => {
  it("rejects reserved eve namespace tool names", () => {
    expect(() =>
      resolveToolValue(
        moduleRef("tools/eve.ts"),
        { description: "bad", execute: async () => "no" },
        APP_OWNER,
      ),
    ).toThrow(/reserved name "eve"/);
  });

  it("handles disabled tools, webSearch path validation, dynamic tools, and standard tools", () => {
    expect(resolveToolValue(moduleRef("tools/bash.ts"), disableTool(), APP_OWNER)).toEqual({
      kind: "disabled",
      name: "bash",
    });

    expect(() =>
      resolveToolValue(moduleRef("tools/search.ts"), webSearch({ provider: "exa" }), APP_OWNER),
    ).toThrow(/must be exported from "tools\/web_search\.ts"/);

    const search = resolveToolValue(
      moduleRef("tools/web_search.ts"),
      webSearch({ provider: "exa" }),
      APP_OWNER,
    );
    expect(search.kind).toBe("web-search-tool");
    if (search.kind !== "web-search-tool") throw new Error("unreachable");
    expect(search.hasExecute).toBe(false);
    expect(search.definition.name).toBe("web_search");

    const dyn = resolveToolValue(
      moduleRef("tools/dyn.ts"),
      defineDynamic(async () => undefined),
      APP_OWNER,
    );
    expect(dyn.kind).toBe("dynamic");

    const custom = resolveToolValue(
      moduleRef("tools/nested/lookup.ts"),
      {
        description: "Look up data",
        endsTurn: true,
        execute: async () => ({ ok: true }),
        label: false,
      },
      APP_OWNER,
    );
    expect(custom.kind).toBe("tool");
    if (custom.kind !== "tool") throw new Error("unreachable");
    expect(custom.hasExecute).toBe(true);
    expect(custom.definition.name).toBe("nested-lookup");
    expect(custom.definition.label).toBe(false);
    expect(custom.definition.endsTurn).toBe(true);
  });
});

describe("resolveConnectionValue & resolveDynamicConnectionValue", () => {
  it("rejects plain objects and reserved names", () => {
    expect(() =>
      resolveConnectionValue(
        { ...moduleRef("connections/linear.ts"), connectionName: "linear" },
        { url: "https://mcp.example.com" },
        APP_OWNER,
      ),
    ).toThrow(/exports a plain object/);

    expect(() =>
      resolveConnectionValue(
        { ...moduleRef("connections/eve.ts"), connectionName: "eve" },
        defineMcpClientConnection({
          description: "Reserved name MCP",
          url: "https://mcp.example.com",
        }),
        APP_OWNER,
      ),
    ).toThrow(/reserved name "eve"/);
  });

  it("resolves static MCP connections and enforces dynamic connection constraints", () => {
    const conn = defineMcpClientConnection({
      description: "Linear MCP",
      url: "https://mcp.example.com",
    });
    const resolved = resolveConnectionValue(
      { ...moduleRef("connections/linear.ts"), connectionName: "linear" },
      conn,
      APP_OWNER,
    );
    expect(resolved.kind).toBe("connection");
    if (resolved.kind !== "connection") throw new Error("unreachable");
    expect(resolved.definition.connectionName).toBe("linear");
    expect(resolved.definition.protocol).toBe("mcp");

    expect(() =>
      resolveDynamicConnectionValue(
        { url: "https://mcp.example.com" },
        { ...moduleRef("connections/dyn.ts"), connectionName: "dyn" },
      ),
    ).toThrow(/must be created by defineMcpClientConnection\(\) or defineOpenAPIConnection\(\)/);

    expect(() =>
      resolveDynamicConnectionValue(
        defineMcpClientConnection({
          auth: {
            getToken: async () => ({ token: "x" }),
          },
          description: "Dynamic auth MCP",
          url: "https://mcp.example.com",
        }),
        { ...moduleRef("connections/dyn.ts"), connectionName: "dyn" },
      ),
    ).toThrow(/must set "instanceKey"/);

    expect(() =>
      resolveDynamicConnectionValue(
        defineMcpClientConnection({
          auth: {
            getToken: async () => ({ token: "tok" }),
            vercelConnect: {
              connector: "slack",
              experimental_events: {
                createAdapter: () => ({}),
                verify: async () => true,
              },
            },
          } as never,
          description: "Events MCP",
          experimental: {
            events: {
              onEvent: async () => {},
            },
          },
          instanceKey: "k1",
          url: "https://mcp.example.com",
        }),
        { ...moduleRef("connections/dyn.ts"), connectionName: "dyn" },
      ),
    ).toThrow(/experimental_events requires a statically authored connection/);
  });
});

describe("resolveSandboxNamespace", () => {
  it("resolves parent overrides, parent selectors, and independent sandboxes", () => {
    const ref = moduleRef("sandbox.ts");
    expect(resolveSandboxNamespace(ref, undefined, "rev-1", true).kind).toBe("parent");
    expect(resolveSandboxNamespace(ref, { default: defineParentSandbox() }, "rev-1").kind).toBe(
      "parent",
    );

    expect(() => resolveSandboxNamespace(ref, { default: () => {} }, "rev-1")).toThrow(
      /to default-export defineSandbox\(\)/,
    );

    const selector = defineSandbox(async () => {
      throw new Error("unused");
    });
    expect(() => resolveSandboxNamespace(ref, { default: selector }, "rev-1")).toThrow(
      /must export an environment/,
    );

    const environment = createFakeSandboxEnvironment();
    const resolved = resolveSandboxNamespace(ref, { default: selector, environment }, "rev-1");
    expect(resolved.kind).toBe("independent");
    if (resolved.kind !== "independent") throw new Error("unreachable");
    expect(resolved.providerName).toBe("test-sandbox");
    expect(resolved.environmentExportName).toBe("environment");
  });
});

describe("resolveDynamicSourceFromValue, instructions, skills, schedules, memory, remote agents", () => {
  it("validates dynamic sentinels", () => {
    expect(() =>
      resolveDynamicSourceFromValue(moduleRef("instructions.ts"), { content: "x" }, "instructions"),
    ).toThrow(/to be created by defineDynamic\(\)/);

    const resolved = resolveDynamicSourceFromValue(
      moduleRef("instructions.ts"),
      defineDynamic(async () => "hi"),
      "instructions",
    );
    expect(typeof resolved.evaluate).toBe("function");
  });

  it("resolves instructions and skills and rejects reserved skill names", () => {
    const instructions = resolveInstructionsValue(
      moduleRef("instructions/intro.ts"),
      { content: "Be concise." },
      APP_OWNER,
    );
    expect(instructions.kind).toBe("instructions");
    if (instructions.kind !== "instructions") throw new Error("unreachable");
    expect(instructions.definition.name).toBe("instructions/intro");

    expect(() =>
      resolveSkillValue(
        moduleRef("skills/eve.ts"),
        { content: "body", description: "desc" },
        APP_OWNER,
      ),
    ).toThrow(/reserved name "eve"/);
  });

  it("rejects workflow-stamped schedule runs and detects schedule collection collisions", () => {
    const workflowRun = Object.assign(async () => {}, {
      workflowId: "wf//schedules/nightly.ts//run",
    });
    expect(() =>
      resolveScheduleValue(
        moduleRef("schedules/nightly.ts"),
        { cron: "0 0 * * *", run: workflowRun },
        APP_OWNER,
      ),
    ).toThrow(/schedules\/nightly\.ts:/);

    const makeCollection = () =>
      defineDynamicSchedules({
        auth: () => ({}),
        id: "alerts",
        inputSchema: z.object({}),
        run: async () => {},
      } as never);
    const first = resolveScheduleCollectionValues(
      moduleRef("schedules/a.ts"),
      makeCollection(),
      "app",
      new Set(),
    );
    const second = resolveScheduleCollectionValues(
      moduleRef("schedules/b.ts"),
      makeCollection(),
      "app",
      new Set(),
    );
    expect(() => assertScheduleCollectionNameAvailable(first, second[0]!)).toThrow(
      /both resolve to the name "alerts"/,
    );
  });

  it("derives memory slots and toggles offersTools based on occupied tool files", () => {
    expect(deriveMemorySlot("memory.ts")).toBe("memory");
    expect(deriveMemorySlot("memory/notes.ts")).toBe("notes");

    const mem = defineMemory({
      provider: {
        recall: {
          "turn.started": async () => undefined,
        },
      },
      scope: "session",
    });
    const withoutConflict = resolveMemoryValue(moduleRef("memory/notes.ts"), mem, new Set());
    expect(withoutConflict.offersTools).toBe(true);

    const withConflict = resolveMemoryValue(moduleRef("memory/notes.ts"), mem, new Set(["notes"]));
    expect(withConflict.offersTools).toBeUndefined();
  });

  it("resolves remote agent urls, deferUrl, header filtering, and missing url errors", async () => {
    const baseRef = {
      ...moduleRef("subagents/remote.ts"),
      description: "Remote helper",
      name: "remote",
      nodeId: "subagents/remote",
      path: "subagents/remote",
    };

    await expect(resolveRemoteAgentValue(baseRef, {})).rejects.toThrow(ResolveAgentError);

    await expect(resolveRemoteAgentValue(baseRef, { url: async () => "   " })).rejects.toThrow(
      /must return a non-empty string/,
    );

    const deferred = await resolveRemoteAgentValue(
      baseRef,
      {
        headers: { authorization: "Bearer ok", ignored: 123 },
        url: async () => "https://remote.example.com",
      },
      { deferUrl: true },
    );
    expect(deferred.url).toBe("");
    expect(deferred.headers).toEqual({ authorization: "Bearer ok" });

    const computed = await resolveRemoteAgentValue(baseRef, {
      forwardPrincipal: true,
      url: async () => "  https://remote.example.com  ",
    });
    expect(computed.url).toBe("https://remote.example.com");
    expect(computed.forwardPrincipal).toBe(true);
  });
});
