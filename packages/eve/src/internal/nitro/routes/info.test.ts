import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildAgentInfoResponse: vi.fn(() => ({ kind: "eve-agent-info", version: 6 })),
  getVercelOidcToken: vi.fn(),
  refreshChatGptState: vi.fn(async () => ({ kind: "ready" as const })),
  loadAgentInfoData: vi.fn(async (): Promise<unknown> => ({
    graph: {
      root: {
        agent: {
          config: {
            modelRouting: { kind: "gateway", target: "openai" },
          },
        },
      },
    },
    hostMetadata: {},
    schedules: [],
  })),
  resolveNitroCompiledArtifactsSource: vi.fn(() => ({
    appRoot: "/tmp/app",
    kind: "disk" as const,
  })),
}));

vi.mock("#compiled/@vercel/oidc/index.js", () => ({
  getVercelOidcToken: mocks.getVercelOidcToken,
}));

vi.mock("#models/openai/chatgpt/token-broker.js", () => ({
  getDefaultCodexTokenBroker: () => ({ refreshState: mocks.refreshChatGptState }),
}));

vi.mock("#internal/nitro/routes/agent-info/build-agent-info-response.js", () => ({
  buildAgentInfoResponse: mocks.buildAgentInfoResponse,
}));

vi.mock("#internal/nitro/routes/agent-info/load-agent-info-data.js", () => ({
  loadAgentInfoData: mocks.loadAgentInfoData,
}));

vi.mock("#internal/nitro/routes/runtime-artifacts.js", () => ({
  resolveNitroCompiledArtifactsSource: mocks.resolveNitroCompiledArtifactsSource,
}));

const ROUTE_INPUT = {
  appRoot: "/tmp/app",
  kind: "development",
} as const;

const GATEWAY_INFO_DATA = {
  graph: {
    root: {
      agent: {
        config: {
          modelRouting: { kind: "gateway" as const, target: "openai" },
        },
      },
    },
  },
  hostMetadata: { nodes: {} },
  schedules: [],
};

const CHATGPT_INFO_DATA = {
  graph: {
    root: {
      agent: {
        config: {
          modelRouting: { kind: "external" as const, provider: "codex" },
        },
      },
    },
  },
  hostMetadata: { nodes: {} },
  schedules: [],
};

async function requestAgentInfo(): Promise<Response> {
  const { handleAgentInfoRequest } = await import("#internal/nitro/routes/info.js");

  return await handleAgentInfoRequest(ROUTE_INPUT, { appRoot: "/tmp/app", kind: "disk" });
}

describe("handleAgentInfoRequest", () => {
  beforeEach(() => {
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    mocks.buildAgentInfoResponse.mockClear();
    mocks.getVercelOidcToken.mockReset();
    mocks.getVercelOidcToken.mockRejectedValue(new Error("not linked"));
    mocks.refreshChatGptState.mockClear();
    mocks.loadAgentInfoData.mockReset();
    mocks.loadAgentInfoData.mockResolvedValue(GATEWAY_INFO_DATA);
    mocks.resolveNitroCompiledArtifactsSource.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loads info from the artifact source it is given", async () => {
    const response = await requestAgentInfo();

    expect(response.status).toBe(200);
    expect(mocks.loadAgentInfoData).toHaveBeenCalledWith({
      compiledArtifactsSource: {
        appRoot: "/tmp/app",
        kind: "disk",
      },
    });
    expect(mocks.buildAgentInfoResponse).toHaveBeenCalledWith(GATEWAY_INFO_DATA, {
      mode: "development",
      gatewayCredentials: { apiKey: false, oidc: false },
    });
    expect(mocks.getVercelOidcToken).toHaveBeenCalledOnce();
  });

  it("builds info from the selected agent's artifacts, not the host's", async () => {
    const { handleAgentInfoRequest } = await import("#internal/nitro/routes/info.js");
    const served = { appRoot: "/tmp/served", kind: "disk" } as const;

    await handleAgentInfoRequest(ROUTE_INPUT, served);

    expect(mocks.loadAgentInfoData).toHaveBeenCalledWith({ compiledArtifactsSource: served });
    expect(mocks.resolveNitroCompiledArtifactsSource).not.toHaveBeenCalled();
  });

  it("reports linked-project OIDC resolved by the Vercel SDK", async () => {
    mocks.getVercelOidcToken.mockResolvedValue("linked-project-token");

    const response = await requestAgentInfo();

    expect(response.status).toBe(200);
    expect(mocks.buildAgentInfoResponse).toHaveBeenCalledWith(GATEWAY_INFO_DATA, {
      mode: "development",
      gatewayCredentials: { apiKey: false, oidc: true },
    });
    expect(mocks.getVercelOidcToken).toHaveBeenCalledOnce();
  });

  it("does not resolve OIDC when an AI Gateway API key is present", async () => {
    vi.stubEnv("AI_GATEWAY_API_KEY", "gateway-key");

    const response = await requestAgentInfo();

    expect(response.status).toBe(200);
    expect(mocks.buildAgentInfoResponse).toHaveBeenCalledWith(GATEWAY_INFO_DATA, {
      mode: "development",
      gatewayCredentials: { apiKey: true, oidc: false },
    });
    expect(mocks.getVercelOidcToken).not.toHaveBeenCalled();
  });

  it("preflights ChatGPT auth for Codex-backed models", async () => {
    mocks.loadAgentInfoData.mockResolvedValue(CHATGPT_INFO_DATA);

    const response = await requestAgentInfo();

    expect(response.status).toBe(200);
    expect(mocks.refreshChatGptState).toHaveBeenCalledOnce();
    expect(mocks.buildAgentInfoResponse).toHaveBeenCalledWith(CHATGPT_INFO_DATA, {
      mode: "development",
      gatewayCredentials: { apiKey: false, oidc: false },
      chatgptAuth: { kind: "ready" },
    });
    expect(mocks.getVercelOidcToken).not.toHaveBeenCalled();
  });
});
