import { describe, expect, it, vi } from "vitest";

import type { ChannelEventOf } from "#definitions/authoring/channel.js";
import {
  composeInteractionCards,
  composeSlackRenderers,
  composeSlackStatus,
  defineSlackRenderer,
  type SlackInteractionCard,
  type SlackStatusContext,
} from "#channels/slack/renderers.js";

function context() {
  const thread = {
    postDirectMessage: vi.fn(async () => undefined),
    postEphemeral: vi.fn(async () => undefined),
  };
  return {
    channel: { slack: {}, state: { channelId: "C1", teamId: null, threadTs: "1.0" }, thread },
    position: { index: 0, line: 1 },
  };
}

async function invoke(handler: unknown, event: unknown): Promise<void> {
  await (handler as (event: unknown, ctx: unknown) => Promise<void>)(event, context());
}

const completed: ChannelEventOf<"content.completed"> = {
  data: { kind: "text", partId: "part_0", phase: "reply", runId: "run_0", value: "Done." },
  scope: { runId: "run_0", turnId: "turn_0" },
  type: "content.completed",
};

describe("composeSlackRenderers", () => {
  it("rejects retired event handlers in factories and directly supplied renderers", () => {
    const renderer = { events: { "input.requested": () => {} } };
    expect(() => defineSlackRenderer(renderer as never)).toThrow("interaction.opened");
    expect(() =>
      composeSlackRenderers([renderer as never], {
        events: {},
        received: async () => undefined,
        taskCard: () => null,
      }),
    ).toThrow("interaction.opened");
  });

  it.each(["turn.setled", "session.started", "toString"])(
    "rejects unknown or unsupported event key %s in factories and directly supplied renderers",
    (unknownKey) => {
      const renderer = {
        events: {
          "turn.settled": () => {},
          [unknownKey]: () => {},
        },
      };
      const expected = `A Slack renderer handles unknown event "${unknownKey}".`;
      expect(() => defineSlackRenderer(renderer as never)).toThrow(expected);
      expect(() =>
        composeSlackRenderers([renderer as never], {
          events: {},
          received: async () => undefined,
          taskCard: () => null,
        }),
      ).toThrow(expected);
    },
  );

  it("runs each renderer around the default with the event and its context", async () => {
    const calls: string[] = [];
    const fallback = vi.fn(async (event: ChannelEventOf<"content.completed">) => {
      calls.push(`default:${String(event.data.value)}`);
    });
    const chain = composeSlackRenderers(
      [
        defineSlackRenderer({
          events: {
            async "content.completed"(event, ctx, next) {
              calls.push(`renderer:${ctx.channel.state.channelId}`);
              await next({ ...event, data: { ...event.data, value: "Done!" } });
            },
          },
        }),
      ],
      {
        events: { "content.completed": fallback },
        received: async () => undefined,
        taskCard: () => null,
      },
    );

    await invoke(chain.events["content.completed"], completed);

    expect(calls).toEqual(["renderer:C1", "default:Done!"]);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("hands renderers a call's streaming input, which eve's default leaves alone", async () => {
    const deltas: string[] = [];
    const chain = composeSlackRenderers(
      [
        defineSlackRenderer({
          events: {
            async "call.input"(event, _ctx, next) {
              deltas.push(event.data.delta);
              await next();
            },
          },
        }),
      ],
      { events: {}, received: async () => undefined, taskCard: () => null },
    );
    const input: ChannelEventOf<"call.input"> = {
      data: { callId: "call_0", delta: '{"root":', kind: "tool", name: "card" },
      scope: { runId: "run_0", turnId: "turn_0" },
      type: "call.input",
    };

    await invoke(chain.events["call.input"], input);

    expect(deltas).toEqual(['{"root":']);
  });

  it("hands a sign-in's renderer only the private delivery surface", async () => {
    let seen: unknown;
    const chain = composeSlackRenderers(
      [
        defineSlackRenderer({
          events: {
            async "interaction.opened"(_event, ctx) {
              seen = ctx.channel;
            },
          },
        }),
      ],
      { events: {}, received: async () => undefined, taskCard: () => null },
    );
    const signIn: ChannelEventOf<"interaction.opened"> = {
      data: {
        interactionId: "int_0",
        request: { kind: "sign-in", prompt: "Sign in to Linear.", signIn: { name: "linear" } },
        subject: { callId: "call_0" },
      },
      scope: { turnId: "turn_0" },
      type: "interaction.opened",
    };

    await invoke(chain.events["interaction.opened"], signIn);

    expect(Object.keys(seen as object).sort()).toEqual([
      "postDirectMessage",
      "postEphemeral",
      "state",
    ]);
  });

  it("runs interactionCard hooks first-outermost and hands eve's default the changed card", () => {
    const seen: string[] = [];
    const chain = composeInteractionCards([
      defineSlackRenderer({
        interactionCard(card, next) {
          seen.push("outer");
          return next({ ...card, destination: "direct-message" });
        },
      }),
      defineSlackRenderer({}),
      defineSlackRenderer({
        interactionCard(card, next) {
          seen.push(`inner:${card.destination}`);
          return next(card);
        },
      }),
    ]);

    const parts = chain({ destination: "thread" } as SlackInteractionCard, (card) => ({
      controls: { blocks: [], text: card.destination },
    }));

    expect(seen).toEqual(["outer", "inner:direct-message"]);
    expect(parts.controls.text).toBe("direct-message");
  });

  it("runs status hooks first-outermost and lets each renderer transform context or status", () => {
    const seen: string[] = [];
    const chain = composeSlackStatus([
      defineSlackRenderer({
        status(ctx, next) {
          seen.push(`outer:${ctx.phase}`);
          const inner = next({ ...ctx, quiet: false });
          return { ...inner, text: inner.text === null ? null : `custom:${inner.text}` };
        },
      }),
      defineSlackRenderer({}),
      defineSlackRenderer({
        status(ctx, next) {
          seen.push(`inner:${String(ctx.quiet)}`);
          const base = next(ctx);
          return { ...base, session: null };
        },
      }),
    ]);

    const result = chain(
      {
        audience: "private",
        codeChannel: false,
        phase: "working",
        quiet: true,
        turnId: "t1",
      } as SlackStatusContext,
      (ctx) => ({
        session: ctx.quiet ? null : "processing",
        text: ctx.quiet ? null : "Thinking...",
      }),
    );

    expect(seen).toEqual(["outer:working", "inner:false"]);
    expect(result).toEqual({ session: null, text: "custom:Thinking..." });

    const innerCalls: boolean[] = [];
    const onceChain = composeSlackStatus([
      defineSlackRenderer({
        status(ctx, next) {
          next(ctx);
          return next({ ...ctx, quiet: false });
        },
      }),
      defineSlackRenderer({
        status(ctx, next) {
          innerCalls.push(ctx.quiet);
          return next(ctx);
        },
      }),
    ]);
    const onceResult = onceChain(
      {
        audience: "private",
        codeChannel: false,
        phase: "working",
        quiet: true,
        turnId: "t1",
      } as SlackStatusContext,
      (ctx) => ({ session: ctx.quiet ? null : "processing", text: null }),
    );
    expect(innerCalls).toEqual([true]);
    expect(onceResult).toEqual({ session: null, text: null });
  });
});
