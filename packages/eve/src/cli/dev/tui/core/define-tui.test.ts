import { describe, expect, it, vi } from "vitest";

import type { SendTurnPayload } from "#client/types.js";
import type { Delivery } from "#shared/delivery.js";
import type { SessionHandle } from "#shared/session.js";
import { MockScreen, MockUserInput } from "#testing/tui/mock-terminal.js";

import { devTuiForTarget, localDevLayer, remoteDevLayer } from "../dev-layers.js";
import { EveTUIRunner } from "../runner.js";
import {
  composeTui,
  defaultTui,
  defineTui,
  isTuiDefinition,
  TuiRuntime,
  type TuiContext,
  type TuiRenderContext,
} from "./index.js";

function emptyDelivery(deliveryId: string): Delivery {
  return {
    deliveryId,
    sessionId: "ses_test_1",
    stream: () => (async function* () {})(),
    result: async () => ({
      deliveryId,
      sessionId: "ses_test_1",
      outcome: "handled",
      sessionEnded: false,
      reply: undefined,
      data: undefined,
      interactions: [],
      status: "completed",
    }),
  };
}

function createFakeSessionHandle(
  recorded: Array<{ message: unknown; options: unknown }>,
): SessionHandle {
  return {
    id: "ses_test_1",
    send: vi.fn(async (message, options) => {
      recorded.push({ message, options });
      return emptyDelivery("del_1");
    }),
    respond: vi.fn(async () => emptyDelivery("del_respond")),
    cancel: vi.fn(async () => emptyDelivery("del_cancel")),
    compact: vi.fn(async () => emptyDelivery("del_compact")),
    clear: vi.fn(async () => emptyDelivery("del_clear")),
    end: vi.fn(async () => emptyDelivery("del_end")),
    stream: vi.fn(() => (async function* () {})()),
  };
}

describe("defineTui composition", () => {
  it("validates layer shapes and brands definitions", () => {
    const def = defineTui({
      statusLine: (_ctx, next) => [...next(), "custom"],
    });
    expect(isTuiDefinition(def)).toBe(true);
    expect(isTuiDefinition({})).toBe(false);

    expect(() => Reflect.apply(defineTui, undefined, [{ unknownStage: () => [] }])).toThrow(
      /has no "unknownStage" property/u,
    );
    expect(() => Reflect.apply(defineTui, undefined, [{ onKey: "nope" }])).toThrow(
      /must be a function/u,
    );
    expect(() => Reflect.apply(defineTui, undefined, [{ use: [{}] }])).toThrow(
      /must be an array of defineTui/u,
    );
  });

  it("composes use layers depth-first so outer layers wrap inner layers and can disable commands", async () => {
    const base = defineTui({
      commands: {
        alpha: { description: "base alpha", run: () => {} },
        beta: { description: "base beta", run: () => {} },
      },
      statusLine: (_ctx, next) => [...next(), "base"],
      prepareSend: ({ payload }, next) =>
        next({ ...payload, metadata: { ...payload.metadata, base: true } }),
    });

    const outer = defineTui({
      use: [base],
      commands: {
        alpha: { description: "outer alpha", run: () => {} },
        beta: undefined,
        gamma: { description: "outer gamma", run: () => {} },
      },
      statusLine: (_ctx, next) => [...next(), "outer"],
      prepareSend: ({ payload }, next) =>
        next({ ...payload, metadata: { ...payload.metadata, outer: true } }),
    });

    const composed = composeTui(outer);
    expect([...composed.commands.keys()]).toEqual(["alpha", "gamma"]);
    expect(composed.commands.get("alpha")?.description).toBe("outer alpha");

    const lines = composed.statusLine({} as TuiRenderContext, () => ["root"]);
    expect(lines).toEqual(["root", "base", "outer"]);

    const prepared = await composed.prepareSend(
      {
        payload: { message: "hi" },
        ctx: {} as TuiContext,
      },
      async (p: SendTurnPayload) => p,
    );
    expect(prepared.metadata).toEqual({ outer: true, base: true });
  });

  it("splits localDevLayer and remoteDevLayer and lets custom layers override remote-disabled commands", () => {
    const localComposed = composeTui(devTuiForTarget("local"));
    expect([...localComposed.disabledCommands]).toEqual([]);

    const remoteComposed = composeTui(devTuiForTarget("remote"));
    expect([...remoteComposed.disabledCommands].sort()).toEqual([
      "add",
      "deploy",
      "info",
      "login",
      "model",
      "traces",
    ]);

    const customRemote = composeTui(
      devTuiForTarget(
        "remote",
        defineTui({
          commands: {
            model: { description: "Custom remote model switcher", run: () => {} },
          },
        }),
      ),
    );
    expect(customRemote.disabledCommands.has("model")).toBe(false);
    expect(customRemote.commands.get("model")?.description).toBe("Custom remote model switcher");
    expect(isTuiDefinition(localDevLayer)).toBe(true);
    expect(isTuiDefinition(remoteDevLayer)).toBe(true);
  });

  it("isolates throwing onEvent layers so subsequent layers still receive events", () => {
    const received: string[] = [];
    const composed = composeTui(
      defineTui([
        {
          onEvent: () => {
            throw new Error("boom");
          },
        },
        {
          onEvent: (event) => {
            received.push(event.type);
          },
        },
      ]),
    );

    composed.onEvent({ type: "session-change", sessionId: "ses_1" }, {} as TuiContext);
    expect(received).toEqual(["session-change"]);
  });
});

describe("TuiRuntime end-to-end customization", () => {
  it("supports custom /model command with argument typeahead, custom statusLine, Ctrl+T keybind, and prepareSend", async () => {
    const input = new MockUserInput();
    const screen = new MockScreen({ columns: 100, rows: 24 });
    const recorded: Array<{ message: unknown; options: unknown }> = [];
    const session = createFakeSessionHandle(recorded);

    let thinking: "low" | "medium" | "high" = "low";
    let model = "anthropic/claude-sonnet-4";

    const customTui = defineTui({
      use: [defaultTui],
      commands: {
        model: {
          description: "Switch active model",
          argumentHint: "<provider/model>",
          takesArgument: true,
          suggest: (arg) =>
            [
              { value: "anthropic/claude-opus-4", label: "anthropic/claude-opus-4" },
              { value: "openai/gpt-5", label: "openai/gpt-5" },
            ].filter((entry) => entry.value.includes(arg)),
          run: (arg, ctx) => {
            model = arg.trim();
            ctx.requestRender();
            return { summary: `Model -> ${model}` };
          },
        },
      },
      onKey({ key, ctx }, next) {
        if (key.type === "ctrl-t") {
          thinking = thinking === "low" ? "medium" : thinking === "medium" ? "high" : "low";
          ctx.requestRender();
          return true;
        }
        return next();
      },
      statusLine(ctx, next) {
        const base = next();
        const extra = `model:${model} · thinking:${thinking} · tokens:${ctx.usage.inputTokens}`;
        return base.length > 0 ? [`${base[0]} · ${extra}`, ...base.slice(1)] : [extra];
      },
      prepareSend({ payload }, next) {
        return next({
          ...payload,
          metadata: { ...payload.metadata, model, thinking },
        });
      },
    });

    const runtime = new TuiRuntime({
      tui: customTui,
      session,
      name: "demo-agent",
      input,
      output: screen,
      color: false,
      unicode: true,
    });

    const runPromise = runtime.run();
    try {
      await screen.waitForText("thinking:low");
      expect(screen.snapshot()).toContain("model:anthropic/claude-sonnet-4");

      input.send("\x14");
      await screen.waitForText("thinking:medium");
      input.send("\x14");
      await screen.waitForText("thinking:high");

      input.type("/model op");
      await screen.waitForText("anthropic/claude-opus-4");
      input.send("\t");
      input.enter();
      await screen.waitForText("Model -> anthropic/claude-opus-4");
      expect(screen.snapshot()).toContain("model:anthropic/claude-opus-4");

      input.type("hello world");
      input.enter();
      await vi.waitFor(() => {
        expect(recorded).toHaveLength(1);
      });
      expect(recorded[0]!.message).toBe("hello world");
      expect((recorded[0]!.options as { metadata?: unknown }).metadata).toEqual({
        model: "anthropic/claude-opus-4",
        thinking: "high",
      });
    } finally {
      runtime.stop();
      await runPromise;
    }
  });

  it("supports custom toolBlock renderers and interactive overlays pushed from onKey", async () => {
    const input = new MockUserInput();
    const screen = new MockScreen({ columns: 100, rows: 24 });
    const session = createFakeSessionHandle([]);

    let pickedItem: string | undefined;

    const customTui = defineTui({
      use: [defaultTui],
      toolBlock(ctx, next) {
        if (ctx.block.toolName === "sql_query") {
          return [`  [SQL TABLE] ${ctx.block.title ?? ""}`];
        }
        return next();
      },
      abovePrompt(_ctx, next) {
        const base = next();
        return pickedItem !== undefined ? [`  Pinned: ${pickedItem}`, ...base] : base;
      },
      onKey({ key, ctx }, next) {
        if (key.type === "ctrl-p") {
          ctx.pushOverlay({
            render: () => ["  [Picker] Press Enter to select README.md, Esc to cancel"],
            onKey: (overlayKey, close) => {
              if (overlayKey.type === "enter") {
                pickedItem = "README.md";
                close();
                return true;
              }
              if (overlayKey.type === "escape") {
                close();
                return true;
              }
              return true;
            },
          });
          return true;
        }
        return next();
      },
    });

    const runtime = new TuiRuntime({
      tui: customTui,
      session,
      name: "demo-agent",
      input,
      output: screen,
      color: false,
      unicode: true,
    });

    const runPromise = runtime.run();
    try {
      await screen.waitForText("demo-agent");

      runtime.context.pushBlock({
        kind: "tool",
        toolName: "sql_query",
        title: "SELECT 1",
        status: "done",
        live: false,
      });
      await screen.waitForText("[SQL TABLE] SELECT 1");

      input.send("\x10");
      await screen.waitForText("[Picker] Press Enter to select README.md");
      input.enter();
      await screen.waitForText("Pinned: README.md");
    } finally {
      runtime.stop();
      await runPromise;
    }
  });

  it("supports HITL approval modal, enterAltScreen views, hideBlock, and double Ctrl+C exit", async () => {
    const input = new MockUserInput();
    const screen = new MockScreen({ columns: 100, rows: 24 });
    const session = createFakeSessionHandle([]);

    const customTui = defineTui({
      use: [defaultTui],
      hideBlock: (block) => block.kind === "log" && block.logLevel === "debug",
      onKey({ key, ctx }, next) {
        if (key.type === "ctrl-g") {
          ctx.enterAltScreen({
            render: () => ["=== Custom AltScreen Viewer ===", "Press q to close"],
            onKey: (altKey, close) => {
              if (altKey.type === "text" && altKey.value === "q") {
                close();
                return true;
              }
              return true;
            },
          });
          return true;
        }
        return next();
      },
    });

    const runtime = new TuiRuntime({
      tui: customTui,
      session,
      name: "demo-agent",
      input,
      output: screen,
      color: false,
      unicode: true,
    });

    const runPromise = runtime.run();
    try {
      await screen.waitForText("demo-agent");

      runtime.context.pushBlock({
        kind: "log",
        logLevel: "debug",
        body: "hidden-debug-line",
        live: false,
      });
      runtime.context.pushBlock({
        kind: "log",
        logLevel: "error",
        body: "visible-error-line",
        live: false,
      });
      await screen.waitForText("visible-error-line");
      expect(screen.snapshot()).not.toContain("hidden-debug-line");

      const approvalPromise = runtime.context.askApproval({
        approvalId: "apr_1",
        toolCallId: "call_1",
        toolName: "bash",
        prompt: "Allow bash: rm -rf /tmp/foo?",
        input: { command: "rm -rf /tmp/foo" },
      });
      await screen.waitForText("Allow bash: rm -rf /tmp/foo?");
      input.enter();
      const approval = await approvalPromise;
      expect(approval.approved).toBe(true);

      input.send("\x07");
      await screen.waitForText("=== Custom AltScreen Viewer ===");
      input.type("q");
      await screen.waitForText("demo-agent");

      input.send("\x03");
      await screen.waitForText("Press Ctrl+C again to exit");
      input.send("\x03");
      await runPromise;
    } finally {
      runtime.stop();
    }
  });

  it("integrates defineTui seamlessly into EveTUIRunner and TerminalRenderer", async () => {
    const input = new MockUserInput();
    const screen = new MockScreen({ columns: 100, rows: 24 });
    const recorded: Array<{ message: unknown; options: unknown }> = [];
    const session = createFakeSessionHandle(recorded);

    let thinking = "medium";
    const devExtension = defineTui({
      commands: {
        boom: {
          description: "Throw to test error isolation",
          run: () => {
            throw new Error("kaboom");
          },
        },
        thinking: {
          description: "Set thinking level",
          run: (arg, ctx) => {
            thinking = arg.trim() || "high";
            ctx.requestRender();
            return { summary: `Thinking -> ${thinking}` };
          },
        },
      },
      onKey({ key, ctx }, next) {
        if (key.type === "ctrl-t") {
          thinking = thinking === "medium" ? "high" : "medium";
          ctx.requestRender();
          return true;
        }
        return next();
      },
      statusLine(_ctx, next) {
        const base = next();
        const extra = `thinking:${thinking}`;
        return base.length > 0 ? [`${base[0]} · ${extra}`, ...base.slice(1)] : [extra];
      },
      prepareSend({ payload }, next) {
        return next({
          ...payload,
          metadata: { ...payload.metadata, thinking },
        });
      },
    });

    const runner = new EveTUIRunner({
      session,
      userInput: input,
      screen,
      tui: devExtension,
    });

    const runPromise = runner.run();
    try {
      await screen.waitForText("thinking:medium");
      input.send("\x14");
      await screen.waitForText("thinking:high");

      input.type("/boom");
      input.enter();
      await screen.waitForText("kaboom");

      input.type("/thinking ultra");
      input.enter();
      await screen.waitForText("thinking:ultra");

      input.type("ping");
      input.enter();
      await vi.waitFor(() => {
        expect(recorded).toHaveLength(1);
      });
      expect((recorded[0]!.options as { metadata?: unknown }).metadata).toEqual({
        thinking: "ultra",
      });

      input.send("\x03");
      input.send("\x03");
      await runPromise;
    } finally {
      input.send("\x03");
      input.send("\x03");
      await runPromise.catch(() => {});
    }
  });

  it("reports disabled built-ins locally, matches mixed-case custom commands, and keeps HITL approvals visible over overlays and alt-screen views", async () => {
    const input = new MockUserInput();
    const screen = new MockScreen({ columns: 100, rows: 24 });
    const recorded: Array<{ message: unknown; options: unknown }> = [];
    const session = createFakeSessionHandle(recorded);

    const tui = devTuiForTarget(
      "remote",
      defineTui({
        commands: {
          myCmd: {
            description: "Mixed-case custom command",
            aliases: ["MyAlias"],
            run: (arg) => ({ summary: `myCmd:${arg}` }),
          },
        },
      }),
    );

    const runtime = new TuiRuntime({
      tui,
      session,
      name: "demo-agent",
      input,
      output: screen,
      color: false,
      unicode: true,
    });

    const runPromise = runtime.run();
    try {
      await screen.waitForText("demo-agent");

      input.type("/deploy");
      input.enter();
      await screen.waitForText("/deploy is not available in this session.");
      expect(recorded).toHaveLength(0);

      input.type("/myCmd hello");
      input.enter();
      await screen.waitForText("myCmd:hello");
      expect(recorded).toHaveLength(0);

      const overlay = runtime.context.pushOverlay({
        render: () => ["=== Custom Overlay ==="],
        onKey: () => true,
      });
      await screen.waitForText("=== Custom Overlay ===");
      const overlayApproval = runtime.context.askApproval({
        approvalId: "apr_overlay",
        toolCallId: "call_overlay",
        toolName: "bash",
        prompt: "Approve over overlay?",
        input: { command: "ls" },
      });
      await screen.waitForText("Approve over overlay?");
      input.enter();
      expect((await overlayApproval).approved).toBe(true);
      await screen.waitForText("=== Custom Overlay ===");
      overlay.close();

      const alt = runtime.context.enterAltScreen({
        render: () => ["=== Custom Alt ==="],
        onKey: () => true,
      });
      await screen.waitForText("=== Custom Alt ===");
      const altApproval = runtime.context.askApproval({
        approvalId: "apr_alt",
        toolCallId: "call_alt",
        toolName: "bash",
        prompt: "Approve over alt?",
        input: { command: "pwd" },
      });
      await screen.waitForText("Approve over alt?");
      input.enter();
      expect((await altApproval).approved).toBe(true);
      await screen.waitForText("=== Custom Alt ===");
      alt.close();
    } finally {
      runtime.stop();
      await runPromise;
    }
  });
});
