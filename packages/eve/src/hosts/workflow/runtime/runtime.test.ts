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
const { installWorkflowVm } = await import("#hosts/workflow/runtime/vm-mode.js");

async function noArgWorkflow(): Promise<string> {
  return "ok";
}

async function oneArgWorkflow(value: string): Promise<string> {
  return value;
}

beforeEach(() => {
  vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "");
  vi.stubEnv("WORKFLOW_VM", "");
  installWorkflowVm(undefined);
});

afterEach(() => {
  installWorkflowVm(undefined);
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

  it("applies installed workflow VM when WORKFLOW_VM and explicit runtime are unset", async () => {
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });
    installWorkflowVm("quickjs");

    await start(oneArgWorkflow, ["hello"]);
    expect(runtimeStartMock).toHaveBeenLastCalledWith(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
      runtime: "quickjs",
    });

    vi.stubEnv("WORKFLOW_VM", "node");
    await start(oneArgWorkflow, ["hello"]);
    expect(runtimeStartMock).toHaveBeenLastCalledWith(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
    });

    vi.stubEnv("WORKFLOW_VM", "");
    await start(oneArgWorkflow, ["hello"], { runtime: "node" });
    expect(runtimeStartMock).toHaveBeenLastCalledWith(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
      runtime: "node",
    });
  });

  it("forces node runtime on cross-deployment starts so rollbacks from QuickJS to Node never strand runs", async () => {
    runtimeStartMock.mockResolvedValue({ runId: "run_handoff" });
    installWorkflowVm("quickjs");
    vi.stubEnv("WORKFLOW_DEPLOYMENT_ID", "dpl_quickjs_old");

    await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_node_new" });
    expect(runtimeStartMock).toHaveBeenLastCalledWith(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
      deploymentId: "dpl_node_new",
      runtime: "node",
    });

    await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_quickjs_old" });
    expect(runtimeStartMock).toHaveBeenLastCalledWith(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
      deploymentId: "dpl_quickjs_old",
      runtime: "quickjs",
    });
  });

  it.each(["foo", "QuickJS", " quickjs "])("rejects invalid WORKFLOW_VM value %j", async (bad) => {
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });
    vi.stubEnv("WORKFLOW_VM", bad);
    await expect(start(oneArgWorkflow, ["hello"])).rejects.toThrow("Invalid WORKFLOW_VM value");
  });
});

describe("speculative-safety step retry caps", () => {
  it("sets maxRetries=0 on idle sandbox stop step", () => {
    expect(stopIdleSessionSandboxStep.maxRetries).toBe(0);
  });
});
