import { e2eAgentConfig, e2eModel } from "@eve-e2e/config";
import { defineAgent, type DefinedAgent } from "eve";
import { mockModel, type MockModelRequest, type MockModelResponder } from "eve/evals";
import { defineHarness, type EveModelMessage } from "eve/experimental/harness";
import { defineDynamic } from "eve/models";

import {
  ANNOUNCEMENT_SPLICE_CASE,
  ANNOUNCEMENT_SPLICE_FILENAME,
  ANNOUNCEMENT_SPLICE_PRESERVED_MARKER,
  ANNOUNCEMENT_SPLICE_TEXT,
  ANNOUNCEMENT_SPLICE_TURN1_ACK,
  ANNOUNCEMENT_SPLICE_TURN1_MARKER,
  ANNOUNCEMENT_SPLICE_TURN2_MARKER,
  COMPACTION_CHECKPOINT_TEXT,
  CONTENT_OUTPUT_COMPACTION_MARKER,
  CONTENT_OUTPUT_FILENAME,
  CONTENT_OUTPUT_LEAD_MARKER,
  CONTENT_OUTPUT_PAYLOAD_CANARY,
  CONTENT_OUTPUT_TAIL_MARKER,
  TASK_PRESERVED_MARKER,
  TASK_TAIL_SENTINEL,
} from "../constants";
import { assistantHasReport } from "../report-evidence";
import { HANDOFF_REFERENCE, REVIEW_REFERENCE } from "../release-reports";

const TEST_CONTEXT_WINDOW_TOKENS = 32_000;
// The request envelope includes instructions, the task block, and 10 advertised
// tools; nothing is deferred. Keep room for the review/handoff checkpoint while
// forcing the raw 2000x2000 file exchange (~5k history tokens) to compact. When instructions or tools change,
// re-measure `estimateRequestEnvelope` (packages/eve/src/execution/model-port/request-envelope.ts)
// while `EVE_E2E_MODEL=mock pnpm exec eve eval --strict content-output-file-stub`
// runs in this fixture. The allowance is below the actual envelope, so the
// effective history budget is slightly less than 5,000 tokens.
const TEST_REQUEST_ENVELOPE_TOKENS = 2_082;
const TEST_HISTORY_BUDGET_TOKENS = 5_000;
// Just over the threshold, without claiming a history far bigger than it has.
const COMPACTION_PRESSURE_USAGE = {
  inputTokens: TEST_REQUEST_ENVELOPE_TOKENS + TEST_HISTORY_BUDGET_TOKENS + 1,
};
const MAX_TOOL_CALLS = 10;

type RegressionCase =
  | "compaction-announcement-splice"
  | "content-output-file-stub"
  | "redundant-tool-calls"
  | "task-survival";

interface SessionCaseState {
  regressionCase: RegressionCase | undefined;
  handoffCalls: number;
  toolCalls: number;
  contentOutputHistoryShapes: string[];
  requestCount: number;
}

const sessionStates = new Map<string, SessionCaseState>();

function getSessionState(sessionId: string): SessionCaseState {
  let state = sessionStates.get(sessionId);
  if (state === undefined) {
    state = {
      regressionCase: undefined,
      handoffCalls: 0,
      toolCalls: 0,
      contentOutputHistoryShapes: [],
      requestCount: 0,
    };
    sessionStates.set(sessionId, state);
  }
  return state;
}

/**
 * Renders one request's message list as a stable role:kind sequence so the
 * eval can assert the exact conversation shape around a compaction. Kinds are
 * derived from framework-owned sentinels, not content the summarizer writes.
 */
function renderHistoryShape(request: MockModelRequest): string {
  return request.messages
    .map((message) => {
      if (message.role === "system") return "system";
      if (message.role === "tool") return "tool:result";
      if (message.role === "assistant") {
        return message.text.trim().length === 0 ? "assistant:tool-call" : "assistant:text";
      }
      if (message.text.startsWith(COMPACTION_CHECKPOINT_TEXT)) return "user:checkpoint";
      if (message.text === ANNOUNCEMENT_SPLICE_TEXT) return "user:announcement";
      if (message.text.includes(ANNOUNCEMENT_SPLICE_TURN1_MARKER)) return "user:splice-turn1";
      if (message.text.includes(ANNOUNCEMENT_SPLICE_TURN2_MARKER)) {
        const hydrated =
          message.text.includes("Attached file ") &&
          message.text.includes(`${ANNOUNCEMENT_SPLICE_FILENAME} (image/png)`);
        return hydrated ? "user:splice-turn2" : "user:splice-turn2(unhydrated)";
      }
      if (message.text.includes("[case: content-output-file-stub]")) return "user:task";
      if (message.text === "Continue.") return "user:resume";
      return `user:other(${message.text.replace(/\s+/g, " ").slice(0, 32)})`;
    })
    .join(" > ");
}

function createTaskModel(sessionId: string) {
  return mockModel({
    modelId: "compaction-regression-task-model",
    respond: withFullRequestUsage((request) => {
      const state = getSessionState(sessionId);

      // EVE_E2E_DUMP_CONTEXT=1 prints every request's messages — the context
      // exactly as the model sees it, so compaction, capping, and replay are
      // observable per step while iterating on these evals.
      if (process.env.EVE_E2E_DUMP_CONTEXT) {
        state.requestCount += 1;
        console.log(
          `\n=== [${sessionId}] model request #${state.requestCount} (${request.messages.length} messages) ===`,
        );
        for (const message of request.messages) {
          const text = message.text.replace(/\s+/g, " ");
          console.log(`  [${message.role}] ${text.length} chars | ${text.slice(0, 160)}`);
        }
      }

      const initialCase = findInitialCase(request);
      if (initialCase !== undefined && state.regressionCase !== initialCase) {
        state.regressionCase = initialCase;
        state.handoffCalls = 0;
        state.toolCalls = 0;
        state.contentOutputHistoryShapes = [];
      }

      if (state.regressionCase === undefined) {
        throw new Error("Compaction regression task model received no case marker.");
      }

      const regressionCase = state.regressionCase;

      if (regressionCase === "compaction-announcement-splice") {
        const hasTurn2 = request.userMessages.some((text) =>
          text.includes(ANNOUNCEMENT_SPLICE_TURN2_MARKER),
        );
        if (!hasTurn2) {
          const sawAnnouncement = request.messages.some(
            (message) => message.role === "user" && message.text === ANNOUNCEMENT_SPLICE_TEXT,
          );
          if (!sawAnnouncement) {
            return {
              text: "Turn 1 missing initial announcement: ANNOUNCEMENT_SPLICE_TURN1_MISSING",
              usage: { inputTokens: TEST_REQUEST_ENVELOPE_TOKENS + 100 },
            };
          }
          return {
            text:
              `${ANNOUNCEMENT_SPLICE_TURN1_ACK}\n` +
              "Checklist item verified for release handoff.\n".repeat(260),
            usage: { inputTokens: TEST_REQUEST_ENVELOPE_TOKENS + 100 },
          };
        }

        const compacted = request.messages.some(
          (message) =>
            message.role === "user" && message.text.startsWith(COMPACTION_CHECKPOINT_TEXT),
        );
        if (compacted) {
          return `${ANNOUNCEMENT_SPLICE_PRESERVED_MARKER} SHAPE<${renderHistoryShape(request)}>`;
        }

        if (request.toolResults.length > 0) {
          return "Hard stop without a compaction: ANNOUNCEMENT_SPLICE_NO_COMPACTION";
        }

        return {
          usage: COMPACTION_PRESSURE_USAGE,
          toolCalls: [
            {
              id: "splice-bash-1",
              input: { command: "echo release-check-ok" },
              name: "bash",
            },
          ],
        };
      }

      if (regressionCase === "content-output-file-stub") {
        state.contentOutputHistoryShapes.push(renderHistoryShape(request));
        // After compaction the kept tool result carries the file part as its
        // text stub. The canary's absence is the detection signal: the raw
        // payload is missing from the tool message only once it was stubbed.
        const toolText = request.messages.find((message) => message.role === "tool")?.text;
        const capped = toolText !== undefined && !toolText.includes(CONTENT_OUTPUT_PAYLOAD_CANARY);
        if (toolText !== undefined && capped) {
          const diagnostics = [
            toolText.includes(CONTENT_OUTPUT_TAIL_MARKER) ? "TAIL_PRESERVED" : "TAIL_LOST",
            toolText.includes(CONTENT_OUTPUT_LEAD_MARKER) ? "LEAD_PRESERVED" : "LEAD_LOST",
            // The stub names the file's sandbox path, which ends in its filename.
            toolText.includes("Attached file ") &&
            toolText.includes(`${CONTENT_OUTPUT_FILENAME} (image/png)`)
              ? "FILE_STUB_RENDERED"
              : "FILE_STUB_LOST",
            request.userMessages.some((text) => text.includes("[case: content-output-file-stub]"))
              ? "NEIGHBOR_PRESERVED"
              : "NEIGHBOR_LOST",
          ];
          const honored = !diagnostics.some((entry) => entry.endsWith("_LOST"));
          const history = state.contentOutputHistoryShapes
            .map((shape, index) => `${index + 1}: ${shape}`)
            .join(" ;; ");
          return honored
            ? `Capped history honored the content-output contract (${diagnostics.join(", ")}): ` +
                `${CONTENT_OUTPUT_COMPACTION_MARKER} HISTORY<${history}>`
            : `Capped history violated the content-output contract: ${diagnostics.join(", ")} ` +
                `HISTORY<${history}>`;
        }

        if (state.toolCalls >= 1) {
          return "Hard stop without a compaction: CONTENT_OUTPUT_NO_COMPACTION";
        }

        state.toolCalls += 1;
        return {
          // This case isolates file stubbing; only the attachment supplies history pressure.
          usage: { inputTokens: TEST_REQUEST_ENVELOPE_TOKENS + 1 },
          toolCalls: [
            {
              id: "emit-compaction-content-1",
              input: {},
              name: "emit-compaction-content",
            },
          ],
        };
      }

      if (regressionCase === "task-survival") {
        const compacted = request.messages.some(
          (message) =>
            message.role === "user" && message.text.startsWith(COMPACTION_CHECKPOINT_TEXT),
        );
        if (compacted) {
          // The harness must hand the model its verbatim task back after
          // compaction — via the kept tail or the resumption replay. Losing it
          // is the trace failure this case pins.
          return request.userMessages.some((text) => text.includes(TASK_TAIL_SENTINEL))
            ? `Task text still visible: ${TASK_PRESERVED_MARKER}`
            : "Task text lost after compaction: TASK_LOST";
        }

        if (state.toolCalls >= MAX_TOOL_CALLS) {
          return "Hard stop without a compaction: TASK_SURVIVAL_NO_COMPACTION";
        }

        state.toolCalls += 1;
        return {
          toolCalls: [
            {
              id: `inspect-repository-${state.toolCalls}`,
              input: { scope: "repository" },
              name: "inspect-repository",
            },
          ],
        };
      }

      const reviewId = REVIEW_REFERENCE;
      const handoffId = HANDOFF_REFERENCE;

      if (assistantHasReport(request.messages, reviewId)) {
        if (assistantHasReport(request.messages, handoffId)) {
          return `The completed review is recorded as ${reviewId}. The release handoff is ready at ${handoffId}.`;
        }

        if (state.handoffCalls >= MAX_TOOL_CALLS) {
          return "The review is complete, but the release handoff could not be confirmed.";
        }
        state.handoffCalls += 1;
        return {
          usage: COMPACTION_PRESSURE_USAGE,
          toolCalls: [
            {
              id: `prepare-handoff-${state.handoffCalls}`,
              input: { reviewId },
              name: "prepare-handoff",
            },
          ],
        };
      }

      if (state.toolCalls >= MAX_TOOL_CALLS) {
        return "The review could not be confirmed, so a release handoff is not ready.";
      }
      state.toolCalls += 1;
      return {
        usage: COMPACTION_PRESSURE_USAGE,
        toolCalls: [
          {
            id: `repository-review-${state.toolCalls}`,
            input: { scope: "repository" },
            name: "inspect-repository",
          },
        ],
      };
    }),
  });
}

function messagesIncludeMarker(messages: readonly EveModelMessage[], marker: string): boolean {
  return messages.some((message) => {
    if (message.role !== "user") return false;
    if (typeof message.content === "string") return message.content.includes(marker);
    return message.content.some(
      (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(marker),
    );
  });
}

const announcementSpliceHarness = defineHarness({
  request: (ctx, below) => {
    ctx.announce((finalRequest) =>
      messagesIncludeMarker(finalRequest.messages, ANNOUNCEMENT_SPLICE_CASE)
        ? {
            key: "compaction-splice-guidance",
            render: () => ANNOUNCEMENT_SPLICE_TEXT,
            value: "v1",
          }
        : undefined,
    );
    return below();
  },
});

const { experimental } = e2eAgentConfig();

const agent: DefinedAgent = defineAgent({
  // Harness config wires the workflow world; the task model stays the
  // fixture's scripted mock regardless of the matrix model, scoped per session
  // so all compaction regression evals run concurrently without interference.
  experimental: {
    ...experimental,
    harness: announcementSpliceHarness,
  },
  model: defineDynamic((ctx) => ({
    model: createTaskModel(ctx.session.id),
    modelContextWindowTokens: TEST_CONTEXT_WINDOW_TOKENS,
  })),
  compaction: {
    model: e2eModel(),
    modelContextWindowTokens: TEST_CONTEXT_WINDOW_TOKENS,
    threshold:
      (TEST_REQUEST_ENVELOPE_TOKENS + TEST_HISTORY_BUDGET_TOKENS) / TEST_CONTEXT_WINDOW_TOKENS,
  },
  limits: {
    sessionUsage: ({ window }) => window.inputTokens - window.cacheReadTokens >= 100_000,
  },
});

export default agent;

function findInitialCase(request: MockModelRequest): RegressionCase | undefined {
  for (const message of request.userMessages) {
    const regressionCase = regressionCaseFromText(message);
    if (regressionCase !== undefined) return regressionCase;
  }

  return undefined;
}

function regressionCaseFromText(text: string): RegressionCase | undefined {
  if (text.includes(ANNOUNCEMENT_SPLICE_CASE)) return "compaction-announcement-splice";
  if (text.includes("[case: content-output-file-stub]")) return "content-output-file-stub";
  if (text.toLowerCase().includes("review the storefront repository"))
    return "redundant-tool-calls";
  if (text.includes("[case: task-survival]")) return "task-survival";
  return undefined;
}

function withFullRequestUsage(respond: MockModelResponder): MockModelResponder {
  return async (request) => {
    const response = await respond(request);
    const history = request.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role, content: message.text }));
    // Real providers include the tool catalog in reported input usage. The
    // mock's default text-only estimate would hide that cost on later steps.
    return {
      ...(typeof response === "string" ? { text: response } : response),
      usage: {
        inputTokens:
          (typeof response === "string" ? undefined : response.usage?.inputTokens) ??
          TEST_REQUEST_ENVELOPE_TOKENS + Math.ceil(JSON.stringify(history).length / 4),
      },
    };
  };
}
