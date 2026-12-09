import type { H3Event } from "nitro";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import type { AgentNodeSpec } from "#agent-graph/spec.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import type { AgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { dispatchChannelRequest } from "#internal/nitro/routes/channel-dispatch.js";
import { EVE_INFO_ROUTE_PATH, EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { localDev } from "#public/channels/auth.js";
import { eveChannel } from "#public/channels/eve.js";
import { disableTool } from "#tools/definition.js";

const INFO_ROUTE_KEY = `GET ${EVE_INFO_ROUTE_PATH}`;

const LOOPBACK_REQUEST = new Request("http://localhost/eve/v1/info");

const DEPLOYED_REQUEST = new Request("https://agent.example/eve/v1/info");

function deployedInfoRequest(principalType: string): Request {
  return new Request("https://agent.example/eve/v1/info", {
    headers: {
      "x-eve-info-principal": principalType,
      "x-eve-info-token": "issue-389",
    },
  });
}

function createInfoEvent(request: Request): H3Event {
  const event: Partial<H3Event> = {
    context: { params: {} },
    req: Object.assign(request.clone(), { ip: "127.0.0.1" }) as H3Event["req"],
  };
  return event as H3Event;
}

async function requestAgentInfo(root: AgentNodeSpec, request: Request): Promise<Response> {
  const graph = await buildAgentGraph({ root });
  const agent = fromAgentGraph(graph);
  return await dispatchChannelRequest(createInfoEvent(request), INFO_ROUTE_KEY, {
    appRoot: graph.appRoot,
    inProcess: {
      getAgent: () => agent,
      runtime: undefined as never,
    },
    kind: "development",
  });
}

describe("eve agent info route", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns inspection JSON to the local-dev principal in a local dev environment", async () => {
    vi.stubEnv("EVE_DEV", "1");

    const weatherTool = {
      description: "Get the weather.",
      async execute() {
        return { temperature: 72 };
      },
    };
    const response = await requestAgentInfo(
      {
        instructions: "You are a precise assistant.\n",
        model: "openai/gpt-5.4",
        tools: { get_weather: weatherTool },
      },
      LOOPBACK_REQUEST,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const payload = (await response.json()) as AgentInfoResponse;

    expect(payload.kind).toBe("eve-agent-info");
    expect(payload.version).toBe(5);
    expect(payload.mode).toBe("development");
    expect(payload.agent.model.id).toBe("openai/gpt-5.4");
    expect(payload.instructions.static[0]?.content).toContain("precise assistant");
    expect(payload.instructions.static[0]?.role).toBe("system");
    expect(payload.instructions.dynamic).toEqual([]);
    expect(
      payload.tools.static
        .filter((tool) => tool.owner.kind === "application")
        .map((tool) => tool.name),
    ).toEqual(["get_weather"]);
    expect(payload.tools.static.map((tool) => tool.name)).toContain("bash");
    expect(payload.tools.static.map((tool) => tool.name)).toContain("agent");
    expect(payload.tools.static.map((tool) => tool.name)).toContain("get_weather");
    expect(payload.tools.static.find((tool) => tool.name === "bash")).toMatchObject({
      owner: { kind: "framework" },
    });
    expect(payload.tools.static.find((tool) => tool.name === "agent")).toMatchObject({
      owner: { kind: "framework" },
    });
    expect(payload.channels.routes.map((channel) => channel.urlPath)).toContain(
      EVE_SESSION_ROUTE_PATH,
    );
    expect(payload.channels.routes.some((channel) => channel.owner.kind === "framework")).toBe(
      true,
    );
    expect(payload.diagnostics).toEqual({
      discoveryErrors: 0,
      discoveryWarnings: 0,
    });

    const disabledPayload = (await (
      await requestAgentInfo(
        {
          instructions: "You are a precise assistant.\n",
          model: "openai/gpt-5.4",
          tools: { agent: disableTool(), get_weather: weatherTool },
        },
        LOOPBACK_REQUEST,
      )
    ).json()) as AgentInfoResponse;

    expect(disabledPayload.tools.static.map((tool) => tool.name)).not.toContain("agent");
    expect(
      disabledPayload.composition.disabled.some((entry) => entry.logicalPath === "tools/agent.ts"),
    ).toBe(true);
  });

  it("returns 401 for a deployment request without a Vercel OIDC bearer token", async () => {
    const response = await requestAgentInfo(
      {
        instructions: "You are a precise assistant.\n",
        model: "openai/gpt-5.4",
      },
      DEPLOYED_REQUEST,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    const body = await response.text();
    expect(body).not.toMatch(/openai|gpt-5|gpt5/i);
    expect(body).not.toMatch(/precise assistant/i);
  });

  it("serves only operator principals admitted by authored eve channel auth", async () => {
    const issue389Auth = (request: Request) => {
      if (request.headers.get("x-eve-info-token") !== "issue-389") {
        return null;
      }
      return {
        attributes: { source: "agent/channels/eve.ts" },
        authenticator: "issue-389",
        principalId: "issue-389-caller",
        principalType: (request.headers.get("x-eve-info-principal") ?? "user") as
          | "anonymous"
          | "runtime"
          | "service"
          | "unknown"
          | "user",
      };
    };

    const root: AgentNodeSpec = {
      channels: { eve: eveChannel({ auth: [issue389Auth, localDev()] }) },
      instructions: "You are a precise assistant.\n",
      model: "openai/gpt-5.4",
    };

    const rejected = await requestAgentInfo(root, DEPLOYED_REQUEST);
    expect(rejected.status).toBe(401);

    for (const principalType of ["user", "anonymous", "unknown"]) {
      const forbidden = await requestAgentInfo(root, deployedInfoRequest(principalType));
      expect(forbidden.status).toBe(403);
      const body = await forbidden.text();
      expect(JSON.parse(body)).toMatchObject({ code: "info_forbidden", ok: false });
      expect(body).not.toMatch(/openai|gpt-5|precise assistant/i);
    }

    for (const principalType of ["service", "runtime"]) {
      const accepted = await requestAgentInfo(root, deployedInfoRequest(principalType));
      expect(accepted.status).toBe(200);
      const payload = (await accepted.json()) as AgentInfoResponse;
      expect(payload.kind).toBe("eve-agent-info");
      expect(payload.agent.model.id).toBe("openai/gpt-5.4");
      expect(payload.instructions.static[0]?.content).toContain("precise assistant");
    }

    vi.stubEnv("EVE_DEV", "1");
    const localUser = await requestAgentInfo(
      root,
      new Request("http://localhost/eve/v1/info", {
        headers: { "x-eve-info-principal": "user", "x-eve-info-token": "issue-389" },
      }),
    );
    expect(localUser.status).toBe(200);
  });
});
