import { describe, expect, it } from "vitest";

import { resolveApprovalPolicy } from "#approval/definition.js";

import bash from "./remote/subagents/modify/tools/bash.js";
import editFile from "./remote/subagents/modify/tools/edit_file.js";
import glob from "./remote/subagents/modify/tools/glob.js";
import grep from "./remote/subagents/modify/tools/grep.js";
import readFile from "./remote/subagents/modify/tools/read_file.js";
import writeFile from "./remote/subagents/modify/tools/write_file.js";

const caller = {
  attributes: {},
  authenticator: "test",
  principalId: "owner@example.com",
  principalType: "user" as const,
};
const participant = { ...caller, principalId: "guest@example.com" };

function decide(tool: typeof bash, steeredBy: readonly (typeof caller)[]) {
  return resolveApprovalPolicy(tool.approval!)({
    abortSignal: new AbortController().signal,
    callId: "call-1",
    session: {
      auth: { current: caller, initiator: caller, steeredBy },
      id: "session",
      turn: { id: "turn-1", sequence: 0 },
    },
    toolName: "read_file",
  } as never);
}

describe("remote self-modification sandbox tools", () => {
  const tools = {
    bash,
    edit_file: editFile,
    glob,
    grep,
    read_file: readFile,
    write_file: writeFile,
  };

  it.each(Object.entries(tools))(
    "%s asks the caller while the turn is steered",
    async (_, tool) => {
      expect(await decide(tool as typeof bash, [participant])).toBe("user-approval");
    },
  );

  it.each(Object.entries(tools))("%s runs without asking when unsteered", async (_, tool) => {
    expect(await decide(tool as typeof bash, [])).toBeUndefined();
  });
});
