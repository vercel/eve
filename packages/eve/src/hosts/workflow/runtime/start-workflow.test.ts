import {
  context as apiContext,
  ROOT_CONTEXT,
  context as otelContext,
  trace as otelTrace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  resolveCurrentWorkflowDeploymentId,
  startWorkflowOnCurrentDeployment,
  startWorkflowOnDeployment,
} from "#hosts/workflow/runtime/start-workflow.js";
import {
  workflowEntryReference,
  workflowToolRunWorkflowReference,
} from "#hosts/workflow/runtime/workflow-references.js";
import { markAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

const getWorldMock = vi.fn();
const startMock = vi.fn();

vi.mock("@workflow/core/runtime", () => ({
  getWorld: (...args: unknown[]) => getWorldMock(...args),
  start: (...args: unknown[]) => startMock(...args),
}));

beforeEach(() => {
  getWorldMock.mockResolvedValue({
    getDeploymentId: vi.fn(async () => "dpl_current"),
  });
  startMock.mockResolvedValue({ runId: "run-1" });
});

afterEach(() => {
  getWorldMock.mockReset();
  startMock.mockReset();
  vi.unstubAllEnvs();
});

describe("workflow references", () => {
  it("uses the installed eve package identity for runtime workflow ids", () => {
    const packageInfo = resolveInstalledPackageInfo();

    expect(workflowEntryReference.workflowId).toBe(`workflow//${packageInfo.name}//workflowEntry`);
    expect(workflowEntryReference.workflowId).not.toContain("/src/execution/");
    expect(workflowEntryReference.workflowId).not.toContain("@");
    expect(workflowToolRunWorkflowReference.workflowId).toBe(
      `workflow//${packageInfo.name}//workflowToolRunWorkflow`,
    );
    expect(workflowToolRunWorkflowReference.workflowId).not.toContain("@");
  });
});

describe("startWorkflowOnCurrentDeployment", () => {
  it("detaches Workflow telemetry only from marked agent contexts", async () => {
    const contextManager = new AsyncLocalStorageContextManager().enable();
    apiContext.setGlobalContextManager(contextManager);
    const caller = otelTrace.wrapSpanContext({
      isRemote: false,
      spanId: "2".repeat(16),
      traceFlags: 1,
      traceId: "1".repeat(32),
    });
    const callerContext = otelTrace.setSpan(ROOT_CONTEXT, caller);
    const observedParents: unknown[] = [];
    startMock.mockImplementation(async () => {
      observedParents.push(otelTrace.getSpan(otelContext.active()));
      return { runId: "run-1" };
    });

    try {
      await otelContext.with(callerContext, async () => {
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
        await startWorkflowOnCurrentDeployment(workflowEntryReference, []);
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
      });
      await otelContext.with(markAgentTraceContext(callerContext), async () => {
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
        await startWorkflowOnCurrentDeployment(workflowEntryReference, []);
        expect(otelTrace.getSpan(otelContext.active())).toBe(caller);
      });
    } finally {
      apiContext.disable();
      contextManager.disable();
    }
    expect(observedParents).toEqual([caller, undefined]);
  });

  it("stamps the deployment id and installed eve version attribute", async () => {
    const packageInfo = resolveInstalledPackageInfo();
    await startWorkflowOnCurrentDeployment(workflowToolRunWorkflowReference, [{ ok: true }], {
      attributes: { custom: "yes" },
    });

    expect(startMock).toHaveBeenCalledWith(
      workflowToolRunWorkflowReference,
      [{ ok: true }],
      expect.objectContaining({
        allowReservedAttributes: true,
        attributes: {
          custom: "yes",
          [EVE_VERSION_ATTRIBUTE]: packageInfo.version,
        },
        deploymentId: "dpl_current",
      }),
    );
  });
});

describe("startWorkflowOnDeployment", () => {
  it("rejects non-exact deployment selectors", async () => {
    await expect(startWorkflowOnDeployment(workflowEntryReference, [], "latest")).rejects.toThrow(
      "exact deployment id",
    );
    await expect(startWorkflowOnDeployment(workflowEntryReference, [], "")).rejects.toThrow(
      "exact deployment id",
    );
    expect(startMock).not.toHaveBeenCalled();
  });

  it("prefers VERCEL_DEPLOYMENT_ID when resolving the current deployment id", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_env");
    await expect(resolveCurrentWorkflowDeploymentId()).resolves.toBe("dpl_env");
    expect(getWorldMock).not.toHaveBeenCalled();
  });
});
