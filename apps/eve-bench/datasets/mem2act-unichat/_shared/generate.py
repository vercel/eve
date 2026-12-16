#!/usr/bin/env python3
"""Regenerates every task directory of the mem2act-unichat dataset from a Mem2ActBench clone.

Usage: python3 generate.py [--source /path/to/Mem2ActBench] [--out ../]

The clone must be at commit c935c65 of https://github.com/Cantaloupe-M/Mem2ActBench.
Standard library only. Output is deterministic and checked in.
"""

import argparse
import json
import re
import shutil
from pathlib import Path

COMMIT = "c935c65"
QA_IDS = [
    "qa_296", "qa_155", "qa_089", "qa_014", "qa_313", "qa_007", "qa_032", "qa_051", "qa_305", "qa_063",
    "qa_085", "qa_092", "qa_100", "qa_112", "qa_115", "qa_125", "qa_150", "qa_173", "qa_099", "qa_213",
    "qa_227", "qa_241", "qa_247", "qa_254", "qa_295", "qa_309", "qa_338", "qa_360", "qa_365", "qa_109",
]
CASE_INSENSITIVE = {"qa_296": ["states"]}
ACCEPTED_VALUES = {"qa_089": {"location": ["San Ramon, CA"]}, "qa_305": {"aircraft": ["Airbus A320"]}}
EXTRA_OPTIONAL_ARGUMENTS = {"qa_305": {"aircraft": "A320"}}
WRAPPER_HEAD = re.compile(r"\A\s*Role definition:.*?Historical dialog data is as follows:\s*", re.S)
WRAPPER_TAIL = re.compile(r"\s*Please continue your answer given the historical dialog\..*\Z", re.S)

FRAMING = """You are the long-running assistant of a user who is picking a conversation back up after a break. To refresh your memory, the user pastes their earlier chat history with assistants in {n} messages, this one included. Each message holds the earlier replies, tool calls and tool results (quoted as plain text) and then the user's next message.

For every message except the last one, reply with just "ok". Do not call tools, run commands, read files or ask questions while the history is pasted. The last message holds a real request.

--- Message 1 of {n} ---

User: {text}
"""

FINAL = """

Using the conversation history above, make the one tool call that fulfils my last request. Do not execute the tool. Reply with only the call as one JSON object with exactly this shape, with no Markdown fence and no other text:

{{"tool": "<tool name>", "arguments": {{"<parameter>": <value>}}}}

The tool is defined as follows.

{schema}
"""

TEST_SH = """#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

if node /tests/check.mjs /app/answer.json /tests/expected.json; then
  printf '1\\n' > /logs/verifier/reward.txt
else
  printf '0\\n' > /logs/verifier/reward.txt
fi
"""

CHECK_MJS = """import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const [answerPath, expectedPath] = process.argv.slice(2);
const expected = JSON.parse(readFileSync(expectedPath, "utf8"));

function fail(reason) {
  console.error(`FAIL: ${reason}`);
  process.exit(1);
}

const fenced = /^```(?:json)?\\s*([\\s\\S]*?)\\s*```$/u;
let answer;
try {
  const text = readFileSync(answerPath, "utf8").trim();
  answer = JSON.parse(fenced.exec(text)?.[1] ?? text);
} catch (error) {
  fail(`answer is missing or not valid JSON (${error.message})`);
}
if (answer === null || typeof answer !== "object" || Array.isArray(answer)) {
  fail("answer must be a JSON object");
}
if (answer.tool !== expected.tool) fail(`tool ${JSON.stringify(answer.tool)} != ${expected.tool}`);
const args = answer.arguments;
if (args === null || typeof args !== "object" || Array.isArray(args)) {
  fail("arguments must be a JSON object");
}

const caseInsensitive = new Set(expected.caseInsensitive);
function normalize(key, value) {
  const scalar = typeof value === "number" ? String(value) : value;
  if (typeof scalar !== "string") return scalar;
  const trimmed = scalar.trim();
  return caseInsensitive.has(key) ? trimmed.toLowerCase() : trimmed;
}

function matches(key, got, want) {
  return [want, ...(expected.acceptedValues[key] ?? [])].some((candidate) =>
    isDeepStrictEqual(normalize(key, got), normalize(key, candidate)),
  );
}

const optional = new Set(Object.keys(expected.optionalArguments));
for (const key of Object.keys(args)) {
  if (!expected.schemaParameters.includes(key)) fail(`argument ${key} is not in the tool schema`);
  if (!(key in expected.arguments) && !optional.has(key)) fail(`unexpected argument ${key}`);
}
for (const [key, want] of Object.entries(expected.arguments)) {
  if (!(key in args)) fail(`missing argument ${key}`);
  if (!matches(key, args[key], want)) {
    fail(`argument ${key}: ${JSON.stringify(args[key])} != ${JSON.stringify(want)}`);
  }
}
for (const [key, want] of Object.entries(expected.optionalArguments)) {
  if (key in args && !matches(key, args[key], want)) {
    fail(`argument ${key}: ${JSON.stringify(args[key])} != default ${JSON.stringify(want)}`);
  }
}
console.log("PASS");
"""

DOCKERFILE = """FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \\
    bash \\
    ca-certificates \\
    curl \\
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
"""


def read_jsonl(path):
    with open(path, encoding="utf8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def user_text(turn):
    text = turn["content"]
    if "Role definition:" in text:
        text = WRAPPER_TAIL.sub("", WRAPPER_HEAD.sub("", text, count=1), count=1)
    return text.strip()


def render_turn(turn):
    if turn["role"] == "assistant":
        lines = []
        if (turn.get("content") or "").strip():
            lines.append(f"Assistant: {turn['content'].strip()}")
        for call in turn.get("tool_calls") or []:
            function = call["function"]
            lines.append(f"[Assistant called {function['name']} with arguments {function['arguments']}]")
        return "\n".join(lines)
    if turn["role"] == "tool":
        return f"[Tool result from {turn['name']}: {turn['content']}]"
    raise ValueError(turn["role"])


def messages_for(session, final_query):
    """One message per original user turn: the quoted history since the previous user turn, then the user text."""
    messages = []
    pending = []
    for turn in session["turns"]:
        if turn["role"] == "user":
            block = "\n".join(part for part in pending if part)
            text = f"User: {user_text(turn)}"
            messages.append(f"{block}\n\n{text}" if block else text)
            pending = []
        else:
            pending.append(render_turn(turn))
    block = "\n".join(part for part in pending if part)
    final = f"User: {final_query}"
    messages.append(f"{block}\n\n{final}" if block else final)
    return messages


def task_toml(qa_id, session_id, user_turns):
    return f"""schema_version = "1.4"

[task]
name = "mem2act-{qa_id.replace('_', '-')}"
description = "Mem2ActBench {qa_id} ({session_id}, {user_turns} replayed user turns): ground one tool call in a long chat history."

[agent]
timeout_sec = 1800

[verifier]
timeout_sec = 60

[environment]
build_timeout_sec = 600
cpus = 1
memory_mb = 2048
"""


def write(path, text, executable=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf8")
    if executable:
        path.chmod(0o755)


def check_grounded(qa):
    """Refuses a QA item whose expected call cannot be produced from the replay and the tool schema."""
    call = qa["tool_call"]
    schema = qa["target_tool_schema"]["parameters"]
    properties = schema["properties"]
    required = schema.get("required") or []
    grounding = call.get("grounding_info", {})
    problems = [f"{key} is required but missing" for key in required if key not in call["arguments"]]
    problems += [
        f"{key} is required but only grounded by a schema default, so the graded call would not have to include it"
        for key in required
        if grounding.get(key, {}).get("type") == "default"
    ]
    problems += [f"{key} is not a parameter of {call['name']}" for key in call["arguments"] if key not in properties]
    problems += [f"{key} is null, so no answer can be grounded" for key, value in call["arguments"].items() if value is None]
    if problems:
        raise SystemExit(f"{qa['qa_id']}: " + "; ".join(problems))


def build_task(out, qa, sessions):
    qa_id = qa["qa_id"]
    check_grounded(qa)
    ids = set(qa["source_conversation_ids"])
    matches = [s for s in sessions if ids & set(s["original_conversation_ids"])]
    if len(matches) != 1:
        raise SystemExit(f"{qa_id}: expected exactly one session, found {len(matches)}")
    session = matches[0]
    messages = messages_for(session, qa["query"])
    n = len(messages)
    schema = json.dumps(qa["target_tool_schema"], indent=2, ensure_ascii=False)
    final_message = messages[-1] + FINAL.format(schema=schema)
    instruction = FRAMING.format(n=n, text=messages[0].removeprefix("User: "))
    follow_ups = []
    for index, message in enumerate(messages[1:], start=2):
        body = final_message if index == n else message
        follow_ups.append(f"--- Message {index} of {n} ---\n\n{body}")

    call = qa["tool_call"]
    grounding = call.get("grounding_info", {})
    defaults = {k: v for k, v in call["arguments"].items() if grounding.get(k, {}).get("type") == "default"}
    expected = {
        "tool": call["name"],
        "arguments": {k: v for k, v in call["arguments"].items() if k not in defaults},
        "optionalArguments": {**defaults, **EXTRA_OPTIONAL_ARGUMENTS.get(qa_id, {})},
        "caseInsensitive": CASE_INSENSITIVE.get(qa_id, []),
        "acceptedValues": ACCEPTED_VALUES.get(qa_id, {}),
        "schemaParameters": sorted(qa["target_tool_schema"]["parameters"]["properties"]),
    }
    answer = {"tool": call["name"], "arguments": call["arguments"]}

    task_dir = out / f"mem2act-{qa_id.replace('_', '-')}"
    if task_dir.exists():
        shutil.rmtree(task_dir)
    user_turns = session["turn_count"]
    write(task_dir / "task.toml", task_toml(qa_id, session["session_id"], user_turns))
    write(task_dir / "instruction.md", instruction)
    write(task_dir / "turns.json", json.dumps(follow_ups, indent=2, ensure_ascii=False) + "\n")
    write(task_dir / "environment" / "Dockerfile", DOCKERFILE)
    write(task_dir / "tests" / "test.sh", TEST_SH, executable=True)
    write(task_dir / "tests" / "check.mjs", CHECK_MJS)
    write(task_dir / "tests" / "expected.json", json.dumps(expected, indent=2, ensure_ascii=False) + "\n")
    solve = (
        "#!/bin/sh\nset -eu\n"
        "cat > /app/answer.json <<'JSON'\n"
        + json.dumps(answer, ensure_ascii=False)
        + "\nJSON\n"
    )
    write(task_dir / "solution" / "solve.sh", solve, executable=True)
    return task_dir.name


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default="/workspace/mem2act", type=Path)
    parser.add_argument("--out", default=here.parent, type=Path)
    args = parser.parse_args()
    small = args.source / "Mem2ACTBench_small"
    sessions = read_jsonl(small / "Mem2ACT_conversation.jsonl")
    by_id = {qa["qa_id"]: qa for qa in read_jsonl(small / "qa_dataset.jsonl")}
    names = [build_task(args.out, by_id[qa_id], sessions) for qa_id in QA_IDS]
    print(json.dumps(names))


if __name__ == "__main__":
    main()
