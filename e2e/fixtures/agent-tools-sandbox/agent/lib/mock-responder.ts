import { SKILL_TOOL } from "@eve-e2e/config/catalog-tools";
import type { MockModelRequest, MockModelResponse } from "eve/evals";

const SUBAGENT_DIRECTIVE = /ask the `([^`]+)` subagent with message:\s*([\s\S]+)/iu;
const CONTINUE_DIRECTIVE =
  /continue the `([^`]+)` subagent task `([^`]+)` with message:\s*([\s\S]+)/iu;
const BASH_DIRECTIVE = /run the bash command `([^`]+)`/iu;
const SKILL_DIRECTIVE = /load the `([^`]+)` skill/iu;

/**
 * Scripted mock for the world suites: sandbox evals phrase every prompt as an
 * explicit directive, so the responder executes exactly the requested tool
 * and replies from its output. Turn state derives from the prompt: a tool
 * message after the latest user message means this turn's call already ran.
 */
export function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";
  // Loaded repository instructions are user messages, so after the clone they can be the last one.
  const clone = request.messages.find(
    ({ role, text }) => role === "user" && text.includes("EVE_SANDBOX_CLONE_INSTRUCTIONS"),
  );
  if (clone !== undefined) return respondToClone(clone.text, request);
  if (message.includes("EVE_SANDBOX_CURL_FANOUT")) {
    return request.toolResults.some((result) => result.name === "bash")
      ? "curl fanout complete"
      : {
          toolCalls: [...message.matchAll(/^curl-\d+: `([^`]+)`$/gmu)].map(([, command]) => ({
            input: { command },
            name: "bash",
          })),
        };
  }
  if (message.includes("EVE_SANDBOX_BASH_JOB")) {
    return respondToBashJob(message, request);
  }
  if (message.includes("EVE_SANDBOX_FILE_TOOLS")) {
    return respondToFileTools(message, request);
  }
  if (message.includes("DYNAMIC-TURN-REPLAY-START")) {
    const gate = request.toolResults.find((result) => result.name === "dynamic-turn-replay-gate");
    if (gate === undefined) {
      return { toolCalls: [{ input: {}, name: "dynamic-turn-replay-gate" }] };
    }
    const probe = request.toolResults.find((result) => result.name === "dynamic_turn_replay_probe");
    return probe === undefined
      ? { toolCalls: [{ input: {}, name: "dynamic_turn_replay_probe" }] }
      : formatOutput(probe.output);
  }

  let lastAuthoredUserIndex = -1;
  let lastToolResultIndex = -1;
  for (let index = 0; index < request.messages.length; index += 1) {
    const entry = request.messages[index]!;
    if (entry.role === "tool") lastToolResultIndex = index;
    if (entry.role === "user" && entry.text === request.lastUserMessage) {
      lastAuthoredUserIndex = index;
    }
  }
  const turnHasToolResult = lastToolResultIndex > lastAuthoredUserIndex;

  const continued = CONTINUE_DIRECTIVE.exec(message);
  if (continued?.[1] !== undefined && continued[2] !== undefined && continued[3] !== undefined) {
    if (!turnHasToolResult) {
      return {
        toolCalls: [{ input: { message: continued[3], taskId: continued[2] }, name: continued[1] }],
      };
    }
    // The task already answered in an earlier turn, so only a result after this message counts.
    return (
      taskResultOf(request, continued[1], lastAuthoredUserIndex) ?? {
        toolCalls: [{ input: {}, name: "eve__task_wait" }],
      }
    );
  }

  const subagent = SUBAGENT_DIRECTIVE.exec(message);
  if (subagent?.[1] !== undefined && subagent[2] !== undefined) {
    if (!turnHasToolResult) {
      return { toolCalls: [{ input: { message: subagent[2] }, name: subagent[1] }] };
    }
    // The agent call returned a receipt; its result arrives in a <task_result> message.
    return (
      taskResultOf(request, subagent[1]) ?? { toolCalls: [{ input: {}, name: "eve__task_wait" }] }
    );
  }

  const bash = BASH_DIRECTIVE.exec(message);
  if (bash?.[1] !== undefined) {
    if (!turnHasToolResult) {
      return { toolCalls: [{ input: { command: bash[1] }, name: "bash" }] };
    }
    if (/reply with the single word:\s*done/iu.test(message)) {
      return "done";
    }
    return bashStdout(request);
  }

  const skill = SKILL_DIRECTIVE.exec(message);
  if (skill?.[1] !== undefined) {
    if (!turnHasToolResult) {
      return { toolCalls: [{ input: { name: skill[1] }, name: SKILL_TOOL }] };
    }
    // Loaded skills instruct an exact reply whose text is the skill body's
    // final line (see the redeploy eval's deploy-note skill).
    return lastNonEmptyLine(toolOutput(request, SKILL_TOOL));
  }

  return `Mock reply: ${message}`;
}

/** Runs the clone, then replies with the repository instructions in the very next model call. */
function respondToClone(message: string, request: MockModelRequest): MockModelResponse | string {
  if (request.toolResults.length === 0) {
    const command = /Run: `([^`]+)`/u.exec(message)?.[1] ?? "";
    return { toolCalls: [{ input: { command }, name: "bash" }] };
  }
  return (
    request.messages.find(
      ({ role, text }) => role === "user" && text.includes("<repository_instructions "),
    )?.text ?? "no repository instructions"
  );
}

/** Starts the slow command, reads its output once, cancels the promoted task, then replies. */
function respondToBashJob(message: string, request: MockModelRequest): MockModelResponse | string {
  const bashResults = request.toolResults
    .filter((result) => result.name === "bash")
    .map((result) => formatOutput(result.output));
  const cancelResults = request.toolResults.filter((result) => result.name === "eve__task_cancel");
  if (bashResults.length === 0) {
    const command = /by running: `([^`]+)`/u.exec(message)?.[1] ?? "";
    return { toolCalls: [{ input: { command }, name: "bash" }] };
  }
  const outputDirectory = /output in ([^)\s]+)/u.exec(bashResults[0]!)?.[1];
  const taskId = /Started task (\S+?)\./u.exec(bashResults[0]!)?.[1];
  if (outputDirectory === undefined || taskId === undefined) {
    return bashResults[0]!;
  }
  if (bashResults.length === 1) {
    const command = `sleep 2; tail -n 1 ${outputDirectory}/stdout`;
    return { toolCalls: [{ input: { command }, name: "bash" }] };
  }
  if (cancelResults.length === 0) {
    return { toolCalls: [{ input: { taskId }, name: "eve__task_cancel" }] };
  }
  return "index job stopped";
}

/** Writes, reads, greps, and cats the note by the relative paths the prompt names. */
function respondToFileTools(
  message: string,
  request: MockModelRequest,
): MockModelResponse | string {
  const [, path = "", draft = ""] =
    /create (\S+) with exactly this content: (\S+)/u.exec(message) ?? [];
  const [, oldText = "", newText = ""] = /replace (\S+) with (\S+) in /u.exec(message) ?? [];
  const steps = [
    { input: { content: draft, filePath: path }, name: "write_file" },
    { input: { filePath: path }, name: "read_file" },
    // Edits as a JSON string, a shape models send, which edit_file repairs before validation.
    { input: { edits: JSON.stringify([{ newText, oldText }]), path }, name: "edit_file" },
    { input: { outputMode: "content", path: "notes", pattern: newText }, name: "grep" },
    { input: { command: `cat ${path}` }, name: "bash" },
  ];
  const next = steps[request.toolResults.length];
  return next === undefined ? bashStdout(request) : { toolCalls: [next] };
}

function taskResultOf(
  request: MockModelRequest,
  tool: string,
  afterIndex = -1,
): string | undefined {
  const pattern = new RegExp(`<task_result [^>]*tool="${tool}"[^>]*>([\\s\\S]*?)</task_result>`);
  for (const entry of request.messages.slice(afterIndex + 1).reverse()) {
    if (entry.role !== "user") continue;
    const body = entry.text.match(pattern)?.[1];
    if (body !== undefined) return body;
  }
  return undefined;
}

function bashStdout(request: MockModelRequest): string {
  const output = formatOutput(
    [...request.toolResults].reverse().find((result) => result.name === "bash")?.output,
  );
  // bash shows the model its stdout, then any `[stderr]` section; a failed command ends with `[exit code: N]`.
  const body = output.replace(/\[exit code: -?\d+\]$/u, "");
  const stderrAt = body.lastIndexOf("\n[stderr]\n");
  const end = stderrAt !== -1 ? stderrAt : body.startsWith("[stderr]\n") ? 0 : body.length;
  return body.slice(0, end).trim();
}

function toolOutput(request: MockModelRequest, name: string): string {
  const output = [...request.toolResults].reverse().find((result) => result.name === name)?.output;
  return formatOutput(output);
}

function formatOutput(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output ?? "");
}

function lastNonEmptyLine(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.at(-1) ?? text;
}
