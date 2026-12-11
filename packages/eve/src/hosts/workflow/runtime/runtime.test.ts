import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stopIdleSessionSandboxStep } from "#hosts/workflow/session/idle-sandbox-step.js";

const runtimeStartMock = vi.fn();
const activeShimMock = vi.fn();

vi.mock("#compiled/@workflow/core/runtime.js", () => ({
  start: (...args: unknown[]) => runtimeStartMock(...args),
}));

vi.mock("#hosts/in-process-workflow-shim.js", () => ({
  activeInProcessWorkflowShim: () => activeShimMock(),
}));

const { start } = await import("#hosts/workflow/runtime/runtime.js");

async function noArgWorkflow(): Promise<string> {
  return "ok";
}

async function oneArgWorkflow(value: string): Promise<string> {
  return value;
}

beforeEach(() => {
  vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "");
});

afterEach(() => {
  runtimeStartMock.mockReset();
  activeShimMock.mockReset();
  vi.unstubAllEnvs();
});

describe("workflow runtime start()", () => {
  it("normalizes all start overloads and enables allowSpeculativeDecisions by default", async () => {
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });

    await start(noArgWorkflow);
    await start(oneArgWorkflow, ["hello"]);
    await start(noArgWorkflow, { deploymentId: "dpl_1" });
    await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_1" });

    expect(runtimeStartMock.mock.calls).toEqual([
      [noArgWorkflow, [], { allowSpeculativeDecisions: true }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: true }],
      [noArgWorkflow, [], { allowSpeculativeDecisions: true, deploymentId: "dpl_1" }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: true, deploymentId: "dpl_1" }],
    ]);
  });

  it.each([
    {
      label: "WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0 suppresses default",
      env: "0",
      options: { deploymentId: "dpl_1" },
      expected: { deploymentId: "dpl_1" },
    },
    {
      label: 'WORKFLOW_ALLOW_SPECULATIVE_DECISIONS="false" suppresses default',
      env: "false",
      options: undefined,
      expected: undefined,
    },
    {
      label: "explicit allowSpeculativeDecisions: false overrides default",
      env: "",
      options: { allowSpeculativeDecisions: false, deploymentId: "dpl_1" },
      expected: { allowSpeculativeDecisions: false, deploymentId: "dpl_1" },
    },
    {
      label: "explicit allowSpeculativeDecisions: true overrides env=0",
      env: "0",
      options: { allowSpeculativeDecisions: true, deploymentId: "dpl_1" },
      expected: { allowSpeculativeDecisions: true, deploymentId: "dpl_1" },
    },
  ])("$label", async ({ env, options, expected }) => {
    vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", env);
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });

    if (options === undefined) {
      await start(oneArgWorkflow, ["hello"]);
    } else {
      await start(oneArgWorkflow, ["hello"], options);
    }

    expect(runtimeStartMock).toHaveBeenCalledWith(oneArgWorkflow, ["hello"], expected);
  });

  it("forwards array args and options-only calls to the active in-process shim", async () => {
    const shimStart = vi.fn().mockResolvedValue({ runId: "shim_1" });
    activeShimMock.mockReturnValue({ start: shimStart });

    await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_1" });
    await start(noArgWorkflow, { deploymentId: "dpl_1" });

    expect(runtimeStartMock).not.toHaveBeenCalled();
    expect(shimStart.mock.calls).toEqual([
      [oneArgWorkflow, ["hello"]],
      [noArgWorkflow, undefined],
    ]);
  });
});

describe("speculative-safety step retry caps", () => {
  it("sets maxRetries=0 on idle sandbox stop step", () => {
    expect(stopIdleSessionSandboxStep.maxRetries).toBe(0);
  });
});
