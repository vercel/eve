import { jsonSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { section, type ToolTable } from "#definitions/definition.js";
import { fromPublicTools, sectionsOf, toPublicTools } from "#definitions/harness/context.js";
import { runStage, stackOf } from "#definitions/harness/stack.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

describe("defineHarness and stack composition", () => {
  it("flattens nested harnesses and rejects unknown stages or misplaced extends: false", () => {
    const inner = defineHarness({ instructions: "Inner." });
    const outer = defineHarness([{ instructions: "Outer." }, inner]);
    expect(outer.layers).toHaveLength(2);

    expect(() => defineHarness({ bogus: true } as never)).toThrow('no "bogus" stage');
    expect(() =>
      defineHarness([{ extends: false, instructions: "Naked." }, { instructions: "Under." }]),
    ).toThrow("must be the last layer");
  });

  it("runs stages outermost first, memoizes below(), and skips ctx when unused", async () => {
    const makeCtx = vi.fn(() => ({ tag: "ctx" }));
    const empty = stackOf([]);
    const bottom = vi.fn(async () => "bottom");
    expect(await runStage(empty, "instructions", makeCtx, bottom)).toBe("bottom");
    expect(makeCtx).not.toHaveBeenCalled();

    const lower = vi.fn(async (_ctx, below: () => Promise<string>) => `lower(${await below()})`);
    const stack = stackOf([
      {
        harness: defineHarness([
          {
            instructions: async (_ctx, below) => {
              const first = await below();
              const second = await below();
              return [...first, ...second];
            },
          },
          {
            instructions: async (_ctx, below) => {
              lower(_ctx, async () => "x");
              return [...(await below()), "mid"];
            },
          },
        ]),
        label: "agent.ts",
      },
    ]);
    const parts = await runStage(stack, "instructions", makeCtx, async () => ["base"]);
    expect(parts).toEqual(["base", "mid", "base", "mid"]);
    expect(lower).toHaveBeenCalledTimes(1);
    expect(makeCtx).toHaveBeenCalledTimes(1);
  });

  it("stops collecting lower harnesses after extends: false", () => {
    const stack = stackOf([
      { harness: defineHarness({ extends: false, instructions: "Only." }), label: "agent.ts" },
      { harness: defineHarness({ instructions: "Ignored." }), label: "ext.ts" },
    ]);
    expect(stack.naked).toBe(true);
    expect(stack.layers).toHaveLength(1);
  });
});

describe("sectionsOf", () => {
  it("preserves base and own slots across reorders and in-place own edits", () => {
    const original = [
      section("eve.instructions", "Base prompt", { order: 10, part: "base" }),
      section("eve.approvals", "Approval note", { order: 300, part: "own" }),
    ];

    const edited = sectionsOf(original, ["Base prompt", "Updated approval note"], "harness");
    expect(edited[0]?.part).toBe("base");
    expect(edited[1]?.part).toBe("own");
    expect(edited[1]?.key).toBe("eve.approvals");
    expect(edited[1]?.text).toBe("Updated approval note");

    const reordered = sectionsOf(original, ["Approval note", "Base prompt", "Added"], "harness");
    expect(reordered.map((entry) => [entry.part, entry.text])).toEqual([
      ["own", "Approval note"],
      ["base", "Base prompt"],
      ["base", "Added"],
    ]);
  });
});

describe("fromPublicTools", () => {
  const baseTable: ToolTable = {
    connections: [],
    entries: new Map([
      [
        "read",
        {
          definition: {
            description: "Read a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "read",
          },
          source: "eve.tools",
        },
      ],
      [
        "write",
        {
          definition: {
            description: "Write a file.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "write",
          },
          source: "eve.tools",
        },
      ],
    ]),
    skills: new Map(),
  };

  it("filters, updates description and deferred, and adds defineTool() entries", () => {
    const container = new ContextContainer();
    const current = toPublicTools(baseTable);
    const updated = fromPublicTools(
      baseTable,
      {
        read: { ...current.read!, deferred: true, description: "Read only." },
        extra: defineTool({
          description: "Extra tool.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
      "agent.ts",
      container,
    );

    expect([...updated.entries.keys()]).toEqual(["read", "extra"]);
    expect(updated.entries.get("read")?.definition.description).toBe("Read only.");
    expect(updated.entries.get("read")?.definition.deferred).toBe(true);
    expect(updated.entries.get("extra")?.definition.description).toBe("Extra tool.");
  });

  it("rejects adding a defineTool() that collides with an existing tool name", () => {
    const container = new ContextContainer();
    expect(() =>
      fromPublicTools(
        baseTable,
        {
          write: defineTool({
            description: "Hijack write.",
            execute: async () => "hijacked",
            inputSchema: {},
          }),
        },
        "agent.ts",
        container,
      ),
    ).toThrow("collides with a tool from the layers below");
  });
});
