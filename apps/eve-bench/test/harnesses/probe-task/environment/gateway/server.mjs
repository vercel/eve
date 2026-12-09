// A scripted stand-in for AI Gateway. It answers as ai-gateway.vercel.sh on the probe task's
// Compose network, so every harness runs its real, unmodified gateway configuration. Each
// conversation takes two model turns: the first calls the shell tool the harness advertises with
// PROBE_COMMAND, and once a tool result comes back, the second replies with FINAL_ANSWER.
// Requests without a shell tool (titles, summaries) get plain text with zero usage, so the
// usage a harness reports is exactly two turns of TURN_USAGE.
//
// When a request names the probe's MCP server (mcp.mjs), which only a harness that configured it
// can, the language-model protocol first finds that server's tool with `toolbox` (or
// `capability_search`) and calls it, then runs the shell turn: four scripted turns.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

import { MCP_SERVER, MCP_TOOL } from "./mcp.mjs";

export { MCP_RESULT, MCP_SERVER, MCP_TOOL } from "./mcp.mjs";

export const PROBE_COMMAND =
  "printf 'probe-ok\\n' > /app/probe.txt && env | sort > /app/probe-env.txt";
export const FINAL_ANSWER = "probe finished";
/** Per scripted turn; cached tokens are part of input, as OpenAI reports them. */
export const TURN_USAGE = { input: 100, cached: 40, output: 20 };

const SHELL_TOOLS = ["exec_command", "shell", "bash", "Bash", "terminal"];
const log = process.env.REQUEST_LOG;

export function handle(method, path, body) {
  if (method === "GET" && path.endsWith("/models")) return json(models(path));
  if (method !== "POST") return { status: 404, body: "" };
  if (path.endsWith("/messages/count_tokens")) return json({ input_tokens: TURN_USAGE.input });
  if (path.endsWith("/chat/completions")) return chat(body);
  if (path.endsWith("/responses")) return responses(body);
  if (path.endsWith("/messages")) return messages(body);
  if (path.endsWith("/language-model")) return languageModel(body);
  return { status: 404, body: "" };
}

function models(path) {
  const id = "openai/gpt-5.4";
  // fx sends its reasoning effort only to a model whose catalog entry lists effort levels.
  const reasoning = {
    type: "language",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
  };
  return path.includes("/claude-code/")
    ? { data: [{ type: "model", id, display_name: id }], has_more: false }
    : { object: "list", data: [{ id, object: "model", owned_by: "eve-bench", ...reasoning }] };
}

/** The shell tool to call and its arguments, filled from the tool's own JSON schema. */
export function shellCall(tools) {
  const tool = SHELL_TOOLS.map((name) => tools.find((candidate) => candidate.name === name)).find(
    Boolean,
  );
  if (!tool) return undefined;
  const schema = tool.schema ?? {};
  const properties = schema.properties ?? {};
  const args = {};
  const commandKey = "cmd" in properties ? "cmd" : "command";
  args[commandKey] =
    properties[commandKey]?.type === "array" ? ["bash", "-c", PROBE_COMMAND] : PROBE_COMMAND;
  for (const key of schema.required ?? []) {
    if (key in args) continue;
    const { type, enum: values } = properties[key] ?? {};
    // fx's shell tool requires an `action` enum whose first value, `run`, starts the command.
    args[key] = values?.length
      ? values[0]
      : type === "number" || type === "integer"
        ? 60_000
        : type === "boolean"
          ? false
          : "Run the probe";
  }
  return { name: tool.name, args };
}

function chat(body) {
  const tools = (body.tools ?? []).map((tool) => ({
    name: tool.function?.name,
    schema: tool.function?.parameters,
  }));
  const answered = (body.messages ?? []).some((message) => message.role === "tool");
  const call = answered ? undefined : shellCall(tools);
  const scripted = answered || call;
  const usage = scripted
    ? chatUsage()
    : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const base = { id: "chatcmpl-probe", created: 0, model: body.model };
  const toolCalls = call
    ? [
        {
          id: "call_probe",
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ]
    : undefined;
  const content = call ? null : answered ? FINAL_ANSWER : "probe";
  const finish = call ? "tool_calls" : "stop";
  const turn = call ? "tool" : answered ? "answer" : undefined;
  if (!body.stream) {
    return json(
      {
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: finish,
          },
        ],
        usage,
      },
      turn,
    );
  }
  const chunk = (fields) => ({ ...base, object: "chat.completion.chunk", ...fields });
  const delta = toolCalls
    ? {
        role: "assistant",
        tool_calls: toolCalls.map((toolCall, index) => ({ index, ...toolCall })),
      }
    : { role: "assistant", content };
  return sse(
    [
      chunk({ choices: [{ index: 0, delta, finish_reason: null }] }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
      chunk({ choices: [], usage }),
      "[DONE]",
    ],
    undefined,
    turn,
  );
}

function chatUsage() {
  return {
    prompt_tokens: TURN_USAGE.input,
    completion_tokens: TURN_USAGE.output,
    total_tokens: TURN_USAGE.input + TURN_USAGE.output,
    prompt_tokens_details: { cached_tokens: TURN_USAGE.cached },
  };
}

function responses(body) {
  const tools = (body.tools ?? [])
    .filter((tool) => tool.type === "function")
    .map((tool) => ({ name: tool.name, schema: tool.parameters }));
  const input = Array.isArray(body.input) ? body.input : [];
  const answered = input.some((item) => (item.type ?? "").endsWith("_call_output"));
  const call = answered ? undefined : shellCall(tools);
  const scripted = answered || call;
  const item = call
    ? {
        type: "function_call",
        id: "fc_probe",
        call_id: "call_probe",
        name: call.name,
        arguments: JSON.stringify(call.args),
        status: "completed",
      }
    : {
        type: "message",
        id: "msg_probe",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: answered ? FINAL_ANSWER : "probe", annotations: [] },
        ],
      };
  const usage = scripted
    ? {
        input_tokens: TURN_USAGE.input,
        input_tokens_details: { cached_tokens: TURN_USAGE.cached },
        output_tokens: TURN_USAGE.output,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: TURN_USAGE.input + TURN_USAGE.output,
      }
    : {
        input_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      };
  const response = {
    id: "resp_probe",
    object: "response",
    created_at: 0,
    model: body.model,
    status: "in_progress",
    output: [],
  };
  const completed = { ...response, status: "completed", output: [item], usage };
  const turn = call ? "tool" : answered ? "answer" : undefined;
  if (!body.stream) return json(completed, turn);
  const events = [
    { type: "response.created", sequence_number: 0, response },
    {
      type: "response.output_item.added",
      sequence_number: 1,
      output_index: 0,
      item: { ...item, status: "in_progress" },
    },
  ];
  if (item.type === "message") {
    const text = item.content[0].text;
    events.push({
      type: "response.output_text.delta",
      sequence_number: 2,
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    });
  }
  events.push(
    { type: "response.output_item.done", sequence_number: 3, output_index: 0, item },
    { type: "response.completed", sequence_number: 4, response: completed },
  );
  return sse(events, (event) => event.type, turn);
}

function messages(body) {
  const tools = (body.tools ?? []).map((tool) => ({ name: tool.name, schema: tool.input_schema }));
  const answered = (body.messages ?? []).some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === "tool_result"),
  );
  const call = answered ? undefined : shellCall(tools);
  const scripted = answered || call;
  const usage = scripted
    ? {
        input_tokens: TURN_USAGE.input - TURN_USAGE.cached,
        cache_read_input_tokens: TURN_USAGE.cached,
        cache_creation_input_tokens: 0,
      }
    : { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const output = scripted ? TURN_USAGE.output : 0;
  const block = call
    ? { type: "tool_use", id: "toolu_probe", name: call.name, input: call.args }
    : { type: "text", text: answered ? FINAL_ANSWER : "probe" };
  const stopReason = call ? "tool_use" : "end_turn";
  const message = {
    id: "msg_probe",
    type: "message",
    role: "assistant",
    model: body.model,
    stop_reason: null,
    stop_sequence: null,
  };
  const turn = call ? "tool" : answered ? "answer" : undefined;
  if (!body.stream) {
    return json(
      {
        ...message,
        content: [block],
        stop_reason: stopReason,
        usage: { ...usage, output_tokens: output },
      },
      turn,
    );
  }
  const delta = call
    ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) }
    : { type: "text_delta", text: block.text };
  const start = call ? { ...block, input: {} } : { type: "text", text: "" };
  return sse(
    [
      {
        type: "message_start",
        message: { ...message, content: [], usage: { ...usage, output_tokens: 0 } },
      },
      { type: "content_block_start", index: 0, content_block: start },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: output },
      },
      { type: "message_stop" },
    ],
    (event) => event.type,
    turn,
  );
}

/**
 * AI Gateway's own protocol, which `@ai-sdk/gateway` speaks: the body is the AI SDK call options,
 * and the stream is one AI SDK stream part per event. Streaming is chosen by a request header that
 * `handle` does not see; opencode streams every call, so this always streams.
 */
function languageModel(body) {
  const tools = (body.tools ?? []).map((tool) => ({ name: tool.name, schema: tool.inputSchema }));
  const ran = (body.prompt ?? [])
    .filter((message) => message.role === "tool")
    .flatMap((message) => message.content ?? [])
    .map((part) => part.toolName);
  const answered = ran.some((name) => SHELL_TOOLS.includes(name));
  const mcp = JSON.stringify(body.prompt ?? []).includes(MCP_SERVER)
    ? mcpCall(tools, ran)
    : undefined;
  const call = mcp ?? (answered ? undefined : shellCall(tools));
  const scripted = answered || call;
  const usage = scripted
    ? {
        inputTokens: {
          total: TURN_USAGE.input,
          noCache: TURN_USAGE.input - TURN_USAGE.cached,
          cacheRead: TURN_USAGE.cached,
          cacheWrite: 0,
        },
        outputTokens: { total: TURN_USAGE.output, text: TURN_USAGE.output, reasoning: 0 },
      }
    : {
        inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      };
  const parts = call
    ? [
        { type: "tool-input-start", id: "call_probe", toolName: call.name },
        { type: "tool-input-delta", id: "call_probe", delta: JSON.stringify(call.args) },
        { type: "tool-input-end", id: "call_probe" },
        {
          type: "tool-call",
          toolCallId: "call_probe",
          toolName: call.name,
          input: JSON.stringify(call.args),
        },
      ]
    : [
        { type: "text-start", id: "text_probe" },
        { type: "text-delta", id: "text_probe", delta: answered ? FINAL_ANSWER : "probe" },
        { type: "text-end", id: "text_probe" },
      ];
  const finishReason = call
    ? { unified: "tool-calls", raw: "tool_use" }
    : { unified: "stop", raw: "end_turn" };
  const turn = call ? (call.turn ?? "tool") : answered ? "answer" : undefined;
  return sse(
    [{ type: "stream-start", warnings: [] }, ...parts, { type: "finish", finishReason, usage }],
    undefined,
    turn,
  );
}

/** The MCP tool once the harness advertises it, or via fx's `toolbox` (search, then run); each runs once. */
function mcpCall(tools, ran) {
  const tool = tools.find(
    (candidate) => candidate.name !== "mcp_select_tool" && candidate.name.endsWith(MCP_TOOL),
  );
  if (tool) return ran.includes(tool.name) ? undefined : { name: tool.name, args: {}, turn: "mcp" };
  if (tools.some((candidate) => candidate.name === "toolbox")) {
    const toolboxRuns = ran.filter((name) => name === "toolbox").length;
    if (toolboxRuns === 0) {
      return {
        name: "toolbox",
        args: { search: "look up the probe record", server: MCP_SERVER },
        turn: "search",
      };
    }
    if (toolboxRuns === 1) {
      return {
        name: "toolbox",
        args: { run: `mcp_${MCP_SERVER}_${MCP_TOOL}`, arguments: {} },
        turn: "mcp",
      };
    }
    return undefined;
  }
  if (
    tools.some((candidate) => candidate.name === "capability_search") &&
    !ran.includes("capability_search")
  ) {
    return {
      name: "capability_search",
      args: { query: "look up the probe record", server: MCP_SERVER },
      turn: "search",
    };
  }
  return undefined;
}

/** `turn` names the scripted turn a reply is (`tool` or `answer`); side requests have none. */
function json(value, turn) {
  return { status: 200, type: "application/json", body: JSON.stringify(value), turn };
}

function sse(events, name, turn) {
  const body = events
    .map((event) =>
      typeof event === "string"
        ? `data: ${event}\n\n`
        : `${name ? `event: ${name(event)}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return { status: 200, type: "text/event-stream", body, turn };
}

function serve(request, response) {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const text = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {}
    const path = new URL(request.url, "http://gateway").pathname;
    const reply = handle(request.method, path, body);
    if (log)
      appendFileSync(
        log,
        `${JSON.stringify({ method: request.method, path, status: reply.status, turn: reply.turn, body })}\n`,
      );
    response.writeHead(reply.status, reply.type ? { "content-type": reply.type } : {});
    response.end(reply.body);
  });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const cert = process.env.TLS_CERT;
  const server = cert
    ? createHttpsServer({ cert: readFileSync(cert), key: readFileSync(process.env.TLS_KEY) }, serve)
    : createHttpServer(serve);
  server.listen(Number(process.env.PORT ?? 443), "0.0.0.0");
}
