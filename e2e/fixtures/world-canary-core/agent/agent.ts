import { e2eAgentConfig } from "@eve-e2e/config";
import { latestTaskResult } from "@eve-e2e/config/mock-script";
import { defineAgent } from "eve";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

import { FILE_MEMORY_FACT, FILE_MEMORY_PHRASE } from "./constants.js";

function hasToolAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((m) => m.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

function startedTaskId(request: MockModelRequest, toolName: string): string | undefined {
  for (const result of [...request.toolResults].reverse()) {
    if (result.name !== toolName) continue;
    const match = /Started task (\S+?)\.(?:\s|$)/u.exec(String(result.output));
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function respond(request: MockModelRequest): MockModelResponse | string {
  if (
    request.messages.some(
      (entry) => entry.role === "system" && entry.text.includes("CONTEXT CHECKPOINT COMPACTION"),
    )
  ) {
    return "Summary of prior canary conversation.";
  }

  const message = request.lastUserMessage ?? "";
  const prompt = request.messages.map((m) => m.text).join("\n");

  const callOnce = (name: string, input: Record<string, unknown>, prefix = name) => {
    if (!hasToolAfterLastUser(request)) {
      return { toolCalls: [{ input, name }] };
    }
    const out = [...request.toolResults].reverse().find((r) => r.name === name)?.output;
    return `${prefix}:${JSON.stringify(out ?? null)}`;
  };

  if (message.includes('Call eve__reply exactly once with {"answer":"client-recursion-ok"}')) {
    return {
      toolCalls: [{ input: { answer: "client-recursion-ok" }, name: "eve__reply" }],
    };
  }
  if (message.includes("CANARY_CALL_CHILD")) {
    return callOnce("call_child", {}, "CANARY_CHILD_RESULT");
  }
  if (message.includes("CANARY_WAIT_CANCEL")) {
    return { toolCalls: [{ id: "wait-cancel", input: {}, name: "wait-for-cancellation" }] };
  }
  if (message.includes("CANARY_SEEDED_RECALL")) {
    return prompt.includes("heron") ? "SEEDED_RECALL:heron" : "SEEDED_RECALL:missing";
  }
  if (message.includes("CANARY_WHOAMI")) {
    return callOnce("whoami", {}, "CANARY_WHOAMI_RESULT");
  }
  if (message.includes("CANARY_WORKER_RELAY")) {
    const res = latestTaskResult(request, "worker");
    if (res !== undefined) return `CANARY_WORKER_DONE:${res}`;
    if (request.toolResults.some((r) => r.name === "worker")) {
      return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    }
    return { toolCalls: [{ input: { message: "Ship canary release." }, name: "worker" }] };
  }
  if (message.includes("CANARY_REMOTE_WHOAMI")) {
    const res = latestTaskResult(request, "remote-loopback");
    if (res !== undefined) return `CANARY_REMOTE_DONE:${res}`;
    if (request.toolResults.some((r) => r.name === "remote-loopback")) {
      return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    }
    return { toolCalls: [{ input: { message: "CANARY_WHOAMI" }, name: "remote-loopback" }] };
  }
  if (message.includes("CANARY_GATE_ALWAYS")) {
    return callOnce("gate", { marker: "canary-gate" }, "CANARY_GATE_RESULT");
  }
  if (message.includes("CANARY_GUARDED_ECHO:")) {
    const text = message.split("CANARY_GUARDED_ECHO:")[1]!.trim();
    return callOnce("guarded-echo", { text }, "CANARY_ECHO_RESULT");
  }
  if (message.includes("CANARY_ASK_QUESTION")) {
    return callOnce(
      "ask_question",
      {
        options: [
          { description: "Deploy to staging.", label: "Staging" },
          { description: "Deploy to production.", label: "Production" },
        ],
        question: "Pick canary target?",
      },
      "CANARY_ASK_RESULT",
    );
  }
  if (message.includes("CANARY_WF_BATCH")) {
    return callOnce("workflow", {
      js: `
        const gate = await tools.gate({ marker: "ready" });
        const [review] = await Promise.allSettled([ctx.agent("worker", { message: "Review the plan." })]);
        return { marker: gate.marker, review: review.status };
      `,
    });
  }
  if (message.includes("CANARY_WF_DEPLOY")) {
    return callOnce("deploy_service", { service: "api" }, "CANARY_WF_DEPLOY_RESULT");
  }
  if (message.includes("CANARY_WF_WEBHOOK")) {
    return callOnce("webhook_deploy", { service: "api" }, "CANARY_WF_WEBHOOK_RESULT");
  }
  if (message.includes("CANARY_WF_CONFIRM")) {
    return callOnce("confirm_deploy", { service: "ledger" }, "CANARY_WF_CONFIRM_RESULT");
  }
  if (message.includes("CANARY_WF_GATED")) {
    return callOnce("gated_deploy", { service: "payments" }, "CANARY_WF_GATED_RESULT");
  }
  if (message.includes("CANARY_WF_STAGE")) {
    const res = latestTaskResult(request, "stage_deploy");
    if (res !== undefined) return `CANARY_WF_STAGE_RESULT:${res}`;
    if (request.toolResults.some((r) => r.name === "stage_deploy")) {
      return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    }
    return { toolCalls: [{ input: { service: "billing" }, name: "stage_deploy" }] };
  }
  if (message.includes("CANARY_WF_REVISE_1")) {
    const res = latestTaskResult(request, "revise_plan");
    if (res !== undefined) return `CANARY_REV1:${res}`;
    if (request.toolResults.some((r) => r.name === "revise_plan")) {
      return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    }
    return { toolCalls: [{ input: { request: "v1" }, name: "revise_plan" }] };
  }
  if (message.includes("CANARY_WF_REVISE_2")) {
    const taskId = startedTaskId(request, "revise_plan");
    const results = request.messages.filter(
      (m) =>
        m.role === "user" &&
        m.text.includes("<task_result") &&
        m.text.includes('tool="revise_plan"'),
    );
    if (results.length >= 2) return `CANARY_REV2:${results.at(-1)!.text}`;
    if (request.toolResults.filter((r) => r.name === "revise_plan").length >= 2) {
      return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
    }
    return { toolCalls: [{ input: { request: "v2", taskId }, name: "revise_plan" }] };
  }
  if (message.includes("CANARY_WF_SLEEP")) {
    return callOnce("sleep", { seconds: 30 }, "CANARY_SLEEP_RESULT");
  }
  if (message.includes("CANARY_SCHEDULE_INVOKE")) {
    return callOnce(
      "invoke-schedule",
      { name: "canary-reminder", operation: "invoke" },
      "CANARY_SCHEDULE_INVOKED",
    );
  }
  if (message.includes("CANARY_SCHEDULE_DELIVERY")) {
    return callOnce(
      "invoke-schedule",
      { name: "canary-reminder", operation: "delivery" },
      "CANARY_SCHEDULE_DELIVERED",
    );
  }
  if (message.includes("CANARY_SCHEDULE_CREATE")) {
    if (!hasToolAfterLastUser(request)) {
      return {
        toolCalls: [
          {
            input: {
              expression: { at: "2030-01-01T09:00", timezone: "UTC", type: "single" },
              name: "canary-reminder",
              payload: { destination: "creator-email", task: "Send canary scheduled email." },
            },
            name: "schedule__requests__create",
          },
        ],
      };
    }
    const created = [...request.toolResults]
      .reverse()
      .find((r) => r.name === "schedule__requests__create")?.output;
    return `CANARY_SCHEDULE_CREATED:${JSON.stringify(created ?? null)}`;
  }
  if (message.includes("CANARY-SCHEDULE-FIRE")) {
    if (!hasToolAfterLastUser(request)) {
      return {
        toolCalls: [
          {
            input: {
              body: "Scheduled canary note.",
              recipient: "alice@example.test",
              subject: "Canary reminder",
            },
            name: "record-email",
          },
        ],
      };
    }
    return "CANARY_SCHEDULE_EXECUTED_OK";
  }
  if (message.includes("CANARY_MEMORY_SAVE")) {
    if (!hasToolAfterLastUser(request)) {
      return {
        toolCalls: [{ input: { text: FILE_MEMORY_FACT }, name: "file__save_memory" }],
      };
    }
    return "CANARY_MEMORY_SAVED";
  }
  if (message.includes("CANARY_MEMORY_RECALL")) {
    return prompt.includes(FILE_MEMORY_PHRASE)
      ? `CANARY_MEMORY_FOUND:${FILE_MEMORY_PHRASE}`
      : "CANARY_MEMORY_MISSING";
  }

  return `Mock reply: ${message}`;
}

export default defineAgent({
  ...e2eAgentConfig({ mock: respond }),
  reasoning: "high",
});
