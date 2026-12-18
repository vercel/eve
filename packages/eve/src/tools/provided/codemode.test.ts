import { describe, expect, it } from "vitest";

import { runWorkflowProgramExecute } from "#hosts/workflow/dynamic-workflow/tool.js";
import { normalizeToolDefinition } from "#internal/authored-definition/schema-backed.js";
import defaultCodemode, { codemode } from "#tools/provided/codemode.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import { readWorkflowProgramOptions } from "#tools/workflow-program-input.js";

describe("codemode", () => {
  it("exports a ready-to-use default tool definition configured for code mode", () => {
    expect(isWorkflowToolDefinition(defaultCodemode)).toBe(true);
    expect(defaultCodemode.execute).toBe(runWorkflowProgramExecute);
    expect(defaultCodemode.description).toContain("Code mode:");
    expect(defaultCodemode.description).toContain("tools.<name>(input)");
    expect(defaultCodemode.description).toContain("search({ query })");
    expect(readWorkflowProgramOptions(defaultCodemode)).toEqual({
      maxSubagents: 100,
      tools: true,
    });
  });

  it("delegates custom maxSubagents to a foreground tools-enabled workflow program", () => {
    const definition = codemode({ maxSubagents: 12 });

    expect(isWorkflowToolDefinition(definition)).toBe(true);
    expect(definition.execute).toBe(runWorkflowProgramExecute);
    expect(definition.description).toContain("Code mode:");
    expect(definition.description).toContain("at most 12 agents");
    expect(readWorkflowProgramOptions(definition)).toEqual({
      maxSubagents: 12,
      tools: true,
    });

    const previousWorkflowId = Reflect.get(runWorkflowProgramExecute, "workflowId");
    Reflect.set(runWorkflowProgramExecute, "workflowId", "workflow//test//codemode");
    try {
      const normalized = normalizeToolDefinition(definition, "Invalid codemode.");
      expect(normalized).toMatchObject({
        kind: "tool",
        definition: {
          workflow: { entryPoint: "execute" },
          workflowProgram: { maxSubagents: 12, tools: true },
        },
      });
    } finally {
      if (previousWorkflowId === undefined) {
        Reflect.deleteProperty(runWorkflowProgramExecute, "workflowId");
      } else {
        Reflect.set(runWorkflowProgramExecute, "workflowId", previousWorkflowId);
      }
    }
  });

  it("validates options and rejects unsupported keys", () => {
    expect(() => codemode(null as never)).toThrow("codemode options must be an object.");
    expect(() => codemode([] as never)).toThrow("codemode options must be an object.");
    expect(() => codemode({ mode: "task" } as never)).toThrow(
      "codemode options do not support mode.",
    );
    expect(() => codemode({ maxSubagents: 0 })).toThrow("between 1 and 128");
    expect(() => codemode({ maxSubagents: 129 })).toThrow("between 1 and 128");
  });
});
