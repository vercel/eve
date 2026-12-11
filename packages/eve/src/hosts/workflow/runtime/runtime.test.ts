import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeSessionStreamStep } from "#hosts/workflow/runtime/close-session-stream-step.js";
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
  it("enables allowSpeculativeDecisions by default across all start overloads", async () => {
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });

    await start(noArgWorkflow);
    await start(oneArgWorkflow, ["hello"]);
    await start(noArgWorkflow, { deploymentId: "dpl_1" });
    await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_1" });

    expect(runtimeStartMock.mock.calls).toEqual([
      [noArgWorkflow, [], { allowSpeculativeDecisions: true }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: true }],
      [noArgWorkflow, { allowSpeculativeDecisions: true, deploymentId: "dpl_1" }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: true, deploymentId: "dpl_1" }],
    ]);
  });

  it("preserves explicit allowSpeculativeDecisions: false", async () => {
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });

    await start(noArgWorkflow, { allowSpeculativeDecisions: false });
    await start(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: false,
      deploymentId: "dpl_1",
    });

    expect(runtimeStartMock.mock.calls).toEqual([
      [noArgWorkflow, { allowSpeculativeDecisions: false }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: false, deploymentId: "dpl_1" }],
    ]);
  });

  it.each(["0", "false"])(
    "suppresses the default when WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=%s",
    async (envValue) => {
      vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", envValue);
      runtimeStartMock.mockResolvedValue({ runId: "run_1" });

      await start(noArgWorkflow);
      await start(oneArgWorkflow, ["hello"]);
      await start(noArgWorkflow, { deploymentId: "dpl_1" });
      await start(oneArgWorkflow, ["hello"], { deploymentId: "dpl_1" });

      expect(runtimeStartMock.mock.calls).toEqual([
        [noArgWorkflow],
        [oneArgWorkflow, ["hello"], undefined],
        [noArgWorkflow, { deploymentId: "dpl_1" }],
        [oneArgWorkflow, ["hello"], { deploymentId: "dpl_1" }],
      ]);
    },
  );

  it("preserves explicit allowSpeculativeDecisions: true even when WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0", async () => {
    vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "0");
    runtimeStartMock.mockResolvedValue({ runId: "run_1" });

    await start(noArgWorkflow, { allowSpeculativeDecisions: true });
    await start(oneArgWorkflow, ["hello"], {
      allowSpeculativeDecisions: true,
      deploymentId: "dpl_1",
    });

    expect(runtimeStartMock.mock.calls).toEqual([
      [noArgWorkflow, { allowSpeculativeDecisions: true }],
      [oneArgWorkflow, ["hello"], { allowSpeculativeDecisions: true, deploymentId: "dpl_1" }],
    ]);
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
  it("sets maxRetries=0 on irreversible session stream close and idle sandbox stop steps", () => {
    expect(closeSessionStreamStep.maxRetries).toBe(0);
    expect(stopIdleSessionSandboxStep.maxRetries).toBe(0);
  });
});
