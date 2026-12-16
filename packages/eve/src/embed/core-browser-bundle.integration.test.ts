import { beforeAll, describe, expect, it } from "vitest";

import * as nodeCore from "#embed/core-entry.js";
import { buildCoreBrowserBundle, type CoreBrowserBundle } from "#testing/core-browser-bundle.js";
import {
  assertCoreReferenceHelloResult,
  runCoreReferenceHelloTurn,
} from "#testing/core-reference-turn.js";

describe("@eve/core self-contained browser bundle", () => {
  let bundle!: CoreBrowserBundle;
  let core!: typeof import("#embed/core-entry.js");

  beforeAll(async () => {
    bundle = await buildCoreBrowserBundle();
    const dataUrl = `data:text/javascript;base64,${Buffer.from(bundle.code, "utf8").toString("base64")}`;
    core = (await import(dataUrl)) as typeof import("#embed/core-entry.js");
  });

  it("matches Node source on the typed reference hello turn", async () => {
    const [nodeResult, browserResult] = await Promise.all([
      runCoreReferenceHelloTurn(nodeCore),
      runCoreReferenceHelloTurn(core),
    ]);
    assertCoreReferenceHelloResult(nodeResult);
    expect(browserResult).toEqual(nodeResult);
  });

  it("bundles with zero external imports and executes without Node-only globals", async () => {
    expect(bundle.imports).toEqual([]);
    expect(bundle.exports).toContain("createCoreSession");
    expect(bundle.exports).toContain("createCoreAgent");
    expect(bundle.exports).toContain("createFencedActorRuntime");
    expect(bundle.exports).toContain("defineHarness");
    expect(bundle.exports).toContain("memory");

    let clock = 1_000;
    let calls = 0;
    const model = {
      specificationVersion: "v3" as const,
      provider: "browser-bundle-test",
      modelId: "scripted",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async () => {
        const index = calls++;
        const chunks =
          index === 0
            ? [
                {
                  input: JSON.stringify({ qty: "invalid" }),
                  toolCallId: "q-bad",
                  toolName: "quote",
                  type: "tool-call" as const,
                },
              ]
            : index === 1
              ? [
                  {
                    input: JSON.stringify({ qty: 5 }),
                    toolCallId: "q-ok",
                    toolName: "quote",
                    type: "tool-call" as const,
                  },
                ]
              : [
                  { id: "t1", type: "text-start" as const },
                  { delta: "bundled-ok", id: "t1", type: "text-delta" as const },
                  { id: "t1", type: "text-end" as const },
                ];
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.enqueue({
                finishReason: { raw: "stop", unified: index < 2 ? "tool-calls" : "stop" },
                type: "finish" as const,
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
                  outputTokens: { reasoning: 0, text: 3, total: 3 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    };

    const executed: number[] = [];
    const session = core.createCoreSession({
      agent: {
        instructions: "Quote items.",
        model: model as never,
        modelContextWindowTokens: 128_000,
        tools: {
          quote: core.defineTool({
            description: "Quote qty.",
            execute: async ({ qty }: { readonly qty: number }) => {
              executed.push(qty);
              return { qty };
            },
            inputSchema: {
              properties: { qty: { type: "integer" } },
              required: ["qty"],
              type: "object",
            },
          }),
        },
      },
      now: () => clock,
      storage: core.memory(),
    });

    try {
      const done = await session.send("Quote five.");
      expect(done.settledTurn?.output).toBe("bundled-ok");
      expect(executed).toEqual([5]);
    } finally {
      session.close();
    }
  });
});
