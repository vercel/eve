import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

const GOAL_E2E_DIR = join(tmpdir(), "eve-e2e-agent-goals");

export function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";

  if (message.includes("Run worker step after stop")) {
    const slug = /for ([0-9A-Za-z_-]+)/u.exec(message)?.[1] ?? "default";
    mkdirSync(GOAL_E2E_DIR, { recursive: true });
    appendFileSync(join(GOAL_E2E_DIR, `worker-provider-calls-${slug}.log`), "1\n", "utf8");
  }

  if (message.includes("Start a long-running goal")) {
    const startKey = /startKey ([0-9A-Za-z._-]+)/u.exec(message)?.[1] ?? "goal-default";
    return once(
      request,
      "goals__goal_create",
      {
        goal: `Optimize benchmark for ${startKey}`,
        budgetUsd: 5,
        startKey,
        timeoutSec: 3600,
      },
      (createOut) => {
        const created = JSON.parse(createOut) as { slug?: string };
        const slug = created.slug ?? startKey;
        return once(
          request,
          "board__schedule",
          {
            every: "15m",
            note: `Check progress, budget, and deadline for ${slug}`,
          },
          (schedOut) => {
            const sched = JSON.parse(schedOut) as { id?: string };
            return `Started goal ${slug} and armed check-in schedule ${sched.id ?? "unknown"}.`;
          },
        );
      },
    );
  }

  if (message.includes("Complete goal")) {
    const slug = /Complete goal ([0-9A-Za-z._-]+)/u.exec(message)?.[1] ?? "goal-default";
    const scheduleId = /schedule ([0-9A-Za-z_-]+)/u.exec(message)?.[1];
    if (!scheduleId) throw new Error("Missing schedule id in prompt.");
    return once(request, "goals__goal_complete", { slug }, () =>
      once(request, "board__cancel_schedule", { id: scheduleId }, () => {
        return `Completed goal ${slug} and canceled schedule ${scheduleId}.`;
      }),
    );
  }

  if (message.includes("Stop goal")) {
    const slug = /Stop goal ([0-9A-Za-z_-]+)/u.exec(message)?.[1] ?? "goal-default";
    const scheduleId = /schedule ([0-9A-Za-z_-]+)/u.exec(message)?.[1];
    if (!scheduleId) throw new Error("Missing schedule id in prompt.");
    return once(request, "goals__goal_stop", { slug }, () =>
      once(request, "board__cancel_schedule", { id: scheduleId }, () => {
        return `Stopped goal ${slug} and canceled schedule ${scheduleId}.`;
      }),
    );
  }

  if (message.includes("Cancel nonexistent schedule")) {
    const scheduleId = /schedule ([0-9A-Za-z_-]+)/u.exec(message)?.[1] ?? "sched-missing";
    return once(request, "board__cancel_schedule", { id: scheduleId }, (out) => {
      return `Cancel attempt result: ${out}`;
    });
  }

  if (message.includes("Bind worker session")) {
    const sessionId = /session ([0-9A-Za-z_-]+)/u.exec(message)?.[1] ?? "unknown";
    const slug = /goal ([0-9A-Za-z_-]+)/u.exec(message)?.[1] ?? "goal-default";
    return once(request, "bind_goal_worker", { sessionId, slug }, (out) => {
      return `Bound worker session: ${out}`;
    });
  }

  return `Mock reply: ${message}`;
}

function once(
  request: MockModelRequest,
  name: string,
  input: unknown,
  onResult: (output: string) => MockModelResponse | string,
): MockModelResponse | string {
  const id = `${name}-${request.userMessageCount}`;
  const result = request.toolResults.find((entry) => entry.id === id);
  return result === undefined
    ? { toolCalls: [{ id, input, name }] }
    : onResult(typeof result.output === "string" ? result.output : JSON.stringify(result.output));
}
