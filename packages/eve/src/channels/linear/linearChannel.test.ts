import { describe, expect, it } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition, type RouteHandlerArgs } from "#channel/routes.js";
import { linearChannel, type LinearChannelState } from "#channels/linear/linearChannel.js";
import { signLinearWebhookBody } from "#channels/linear/verify.js";
import {
  mockChannelContext,
  type ObservedChannelDelivery,
} from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";

const SECRET = "linear-webhook-secret";

function signedLinearRequest(payload: Record<string, unknown>): Request {
  const body = JSON.stringify({ webhookTimestamp: Date.now(), ...payload });
  return new Request("https://example.com/eve/v1/linear", {
    body,
    headers: {
      "content-type": "application/json",
      "linear-delivery": "delivery-1",
      "linear-event": "AgentSessionEvent",
      "linear-signature": signLinearWebhookBody(body, SECRET),
    },
    method: "POST",
  });
}

describe("linearChannel inbound bounds", () => {
  it("bounds previousComments spliced into model context while keeping the event intact", async () => {
    const seenPreviousComments: string[][] = [];
    const channel = linearChannel({
      credentials: { webhookSecret: SECRET },
      onAgentSession(_ctx, event) {
        seenPreviousComments.push([...event.previousComments]);
        return { auth: null };
      },
    });
    expect(isCompiledChannel(channel)).toBe(true);
    if (!isCompiledChannel(channel)) return;

    const route = channel.routes.find(isHttpRouteDefinition);
    expect(route).toBeDefined();
    const deliveries: ObservedChannelDelivery<LinearChannelState>[] = [];
    const { from, resolveSession } = mockChannelContext<LinearChannelState>((_token, delivery) => {
      deliveries.push(delivery);
    });
    const pending: Promise<unknown>[] = [];

    const previousComments = Array.from({ length: 25 }, (_, i) => `comment-${i}`);
    const response = await route!.handler(
      signedLinearRequest({
        action: "created",
        agentSession: {
          id: "session-1",
          issue: { id: "issue-1", identifier: "ENG-1", title: "Test" },
        },
        previousComments,
        promptContext: "Investigate this issue",
        type: "AgentSessionEvent",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: () => {
          throw new Error("unused");
        },
        from,
        params: {},
        requestIp: null,
        resolveSession,
        to: () => {
          throw new Error("unused");
        },
        waitUntil: (task) => {
          pending.push(task);
        },
      } as RouteHandlerArgs<LinearChannelState>,
    );

    expect(response.status).toBe(200);
    await Promise.all(pending);

    expect(seenPreviousComments).toEqual([previousComments]);
    expect(deliveries).toHaveLength(1);
    const delivery = deliveries[0]!;
    const context = "context" in delivery ? (delivery.context ?? []) : [];
    expect(context).toContain("comment-24");
    expect(context).not.toContain("comment-0");
    expect(context).toContain("previous_comments_truncated: true (showing 20 of 25)");
  });
});
