import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Client, type AgentInfoResult } from "#client/index.js";
import { createTestAgentInfoResult } from "#testing/channel-fixtures/agent-info-fixture.js";

import { EveTUIRunner, type AgentTUIRenderer } from "./runner.js";
import { detectSetupIssues } from "./setup/setup-issues.js";
import { createFakeSetupFlowRenderer } from "#testing/tui/fake-setup-flow-renderer.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE_GATEWAY_INFO = createTestAgentInfoResult({
  agentRoot: "/app/agent",
  appRoot: "/app",
  modelId: "openai/gpt-5.5",
  name: "Agent",
});
const DISCONNECTED_GATEWAY_INFO: AgentInfoResult = {
  ...BASE_GATEWAY_INFO,
  agent: {
    ...BASE_GATEWAY_INFO.agent,
    model: {
      endpoint: { kind: "gateway", connected: false },
      id: "openai/gpt-5.5",
      routing: { kind: "gateway", target: "openai" },
    },
  },
};

async function linkedAppRoot(): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-boot-detect-"));
  await mkdir(join(appRoot, ".vercel"), { recursive: true });
  await writeFile(join(appRoot, ".vercel", "project.json"), "{}", "utf8");
  return appRoot;
}

describe("BOOT_DETECTIONS against a real directory", () => {
  it("stays quiet when a compiled gateway model has a credential present", async () => {
    const appRoot = await linkedAppRoot();
    const issues = await detectSetupIssues({
      appRoot,
      env: { AI_GATEWAY_API_KEY: "k" },
      info: DISCONNECTED_GATEWAY_INFO,
    });
    expect(issues).toEqual([]);
  });

  it("defers model diagnosis when runtime info is unavailable", async () => {
    const appRoot = await linkedAppRoot();
    expect(await detectSetupIssues({ appRoot, env: {} })).toEqual([]);
  });

  it("diagnoses a linked project with disconnected model access", async () => {
    const appRoot = await linkedAppRoot();
    const issues = await detectSetupIssues({
      appRoot,
      env: {},
      info: DISCONNECTED_GATEWAY_INFO,
    });

    expect(issues).toEqual([
      {
        kind: "attention",
        label: "AI Gateway credentials missing",
        command: "/login",
      },
    ]);
  });

  it("opens only login during onboarding when inspection is unavailable", async () => {
    const appRoot = await linkedAppRoot();
    const client = new Client({ baseUrl: "http://localhost:3000" });
    vi.spyOn(client, "info").mockRejectedValue(new Error("inspection unavailable"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ revision: "snapshot-a" })),
    );
    const order: string[] = [];
    const handle = vi.fn(async (command: { name: string }) => {
      order.push(command.name);
      return { message: `/${command.name} dismissed.` };
    });
    const readInput = vi.fn(async () => {
      order.push("prompt");
      return undefined;
    });
    const renderer: AgentTUIRenderer = {
      readInput,
      setupFlow: createFakeSetupFlowRenderer(),
    };
    const runner = new EveTUIRunner({
      appRoot,
      client,
      detectProjectIdentity: vi.fn(async () => undefined),
      getVercelAuthStatus: vi.fn(async (): Promise<"authenticated"> => "authenticated"),
      promptCommandHandler: { handle },
      renderer,
      serverUrl: "http://localhost:3000",
      onboard: true,
    });

    await runner.run();

    expect(handle).toHaveBeenCalledExactlyOnceWith(
      { type: "extension", name: "login", argument: "" },
      expect.objectContaining({ renderer, title: "eve", initialModelStep: "provider" }),
    );
    expect(readInput).toHaveBeenCalledOnce();
    expect(order).toEqual(["login", "prompt"]);
  });

  it("settles onboarding that already ran on the startup screen instead of opening login again", async () => {
    const appRoot = await linkedAppRoot();
    const client = new Client({ baseUrl: "http://localhost:3000" });
    vi.spyOn(client, "info").mockRejectedValue(new Error("inspection unavailable"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ revision: "snapshot-a" })),
    );
    const handle = vi.fn(async () => ({ message: "" }));
    const readInput = vi.fn(async () => undefined);
    const onOnboardingStep = vi.fn();
    const onOnboardingTerminal = vi.fn();
    const runner = new EveTUIRunner({
      onOnboardingStep,
      onOnboardingTerminal,
      appRoot,
      client,
      detectProjectIdentity: vi.fn(async () => undefined),
      getVercelAuthStatus: vi.fn(async (): Promise<"authenticated"> => "authenticated"),
      promptCommandHandler: { handle },
      renderer: { readInput, setupFlow: createFakeSetupFlowRenderer() },
      serverUrl: "http://localhost:3000",
      onboard: true,
      startupOnboarding: { outcome: { message: "", summary: "Connected" } },
    });

    await runner.run();

    expect(handle).not.toHaveBeenCalled();
    expect(readInput).toHaveBeenCalledOnce();
    expect(onOnboardingStep.mock.calls).toEqual([
      [{ flow: "onboarding", step: "connection_ready" }],
    ]);
    expect(onOnboardingTerminal).toHaveBeenCalledExactlyOnceWith({
      flow: "onboarding",
      step: "model_provider",
      result: "completed",
    });
  });

  it.each([
    ["points an unconnected model at /login", DISCONNECTED_GATEWAY_INFO, true],
    ["stays quiet about a connected model", BASE_GATEWAY_INFO, false],
  ] as const)("%s after onboarding that eve init ran", async (_name, info, warned) => {
    const appRoot = await linkedAppRoot();
    const client = new Client({ baseUrl: "http://localhost:3000" });
    vi.spyOn(client, "info").mockResolvedValue(info);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ revision: "snapshot-a" })),
    );
    const handle = vi.fn(async () => ({ message: "" }));
    const renderSetupWarning = vi.fn();
    const runner = new EveTUIRunner({
      appRoot,
      client,
      detectProjectIdentity: vi.fn(async () => undefined),
      getVercelAuthStatus: vi.fn(async (): Promise<"authenticated"> => "authenticated"),
      promptCommandHandler: { handle },
      renderer: {
        readInput: vi.fn(async () => undefined),
        renderSetupWarning,
        clearSetupWarning: vi.fn(),
        setupFlow: createFakeSetupFlowRenderer(),
      },
      serverUrl: "http://localhost:3000",
      onboard: true,
      startupOnboarding: { outcome: undefined, reported: true },
    });

    await runner.run();

    expect(handle).not.toHaveBeenCalled();
    if (warned) {
      expect(renderSetupWarning).toHaveBeenCalledWith(expect.stringContaining("/login"));
    } else {
      expect(renderSetupWarning).not.toHaveBeenCalled();
    }
  });
});
