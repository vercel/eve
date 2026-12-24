import type { AnyEventRequest } from "@workflow/world";
import { vi } from "vitest";

import { forgetSessionLive } from "#definitions/cached-slot.js";
import type { currentTestWorld } from "#testing/workflow-test-world.js";

export interface WorkflowStepAttempt {
  readonly name: string;
  readonly runId: string;
}

export interface WorkflowStepFaultPlan {
  loseCompletion?(step: WorkflowStepAttempt): boolean;
  failWrite?(step: WorkflowStepAttempt, chunk: Uint8Array): boolean;
  readonly failFirstWrites?: number;
  readonly holdRetry?: { readonly wait: Promise<void> };
}

export interface InstalledWorkflowStepFaults {
  failedWrites(): number;
  restore(): void;
}

function shortStepName(raw: string): string {
  return raw.split("//").at(-1) ?? raw;
}

export function installWorkflowStepFaults(
  testWorld: ReturnType<typeof currentTestWorld>,
  plan: WorkflowStepFaultPlan,
): InstalledWorkflowStepFaults {
  const { world } = testWorld;
  const createBatch = world.events.createBatch;
  world.events.createBatch = undefined;
  const create = world.events.create.bind(world.events);
  let failedWrites = 0;
  let failingWrites = plan.failFirstWrites ?? 0;
  let failNextWrite = false;
  let activeTurnStep: WorkflowStepAttempt | undefined;
  const getWriter = WritableStream.prototype.getWriter;
  const writerSpy = vi.spyOn(WritableStream.prototype, "getWriter").mockImplementation(function (
    this: WritableStream<Uint8Array>,
  ) {
    const writer = getWriter.call(this);
    const write = writer.write.bind(writer);
    writer.write = async (chunk) => {
      if (failNextWrite) {
        failNextWrite = false;
        failedWrites += 1;
        throw new Error("The session stream is unavailable");
      }
      if (
        activeTurnStep !== undefined &&
        chunk instanceof Uint8Array &&
        plan.failWrite?.(activeTurnStep, chunk) === true
      ) {
        failedWrites += 1;
        throw new Error("The session stream is unavailable");
      }
      return await write(chunk);
    };
    return writer;
  });
  const eventSpy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
    const [runId, event] = args as [string, AnyEventRequest];
    const rawName =
      event.eventType === "step_started" ||
      event.eventType === "step_completed" ||
      event.eventType === "step_retrying"
        ? String((event.eventData as { stepName?: string }).stepName ?? "")
        : "";
    const stepName = rawName.length > 0 ? shortStepName(rawName) : undefined;
    if (event.eventType === "step_started" && stepName !== undefined && runId !== null) {
      if (stepName === "turnStep" || rawName.includes("turnStep")) {
        activeTurnStep = { name: stepName, runId };
        if (failingWrites > 0) {
          failingWrites -= 1;
          failNextWrite = true;
        }
      }
    }
    if (event.eventType === "step_retrying" && plan.holdRetry !== undefined) {
      await plan.holdRetry.wait;
    }
    if (
      event.eventType === "step_completed" &&
      stepName !== undefined &&
      runId !== null &&
      plan.loseCompletion?.({ name: stepName, runId }) === true
    ) {
      forgetSessionLive(runId);
      testWorld.redeliverNextFailure();
      throw new Error("Process exited after publication, before checkpoint");
    }
    return await create(...args);
  });
  return {
    failedWrites: () => failedWrites,
    restore() {
      eventSpy.mockRestore();
      writerSpy.mockRestore();
      world.events.createBatch = createBatch;
    },
  };
}
