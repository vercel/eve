import { setTimeout as sleep } from "node:timers/promises";

import type { ChannelFrom } from "#channel/channel-operations.js";
import type { RouteHandlerArgs } from "#channel/routes.js";
import { WAIT_UNTIL_TIMEOUT_MS } from "#channel/background-work.js";
import type { Delivery } from "#shared/delivery.js";
import { EVE_DEV_AWAIT_DELIVERIES_HEADER, EVE_DEV_DELIVERIES_HEADER } from "#protocol/routes.js";

export interface DevDeliveryCapture {
  waitUntil(next: (task: Promise<unknown>) => void): (task: Promise<unknown>) => void;
  routeArgs(args: RouteHandlerArgs): RouteHandlerArgs;
  respond(response: Response): Promise<Response>;
}

export function devDeliveryCapture(
  development: boolean,
  request: Request,
): DevDeliveryCapture | undefined {
  if (!development || request.headers.get(EVE_DEV_AWAIT_DELIVERIES_HEADER) !== "1") {
    return undefined;
  }
  const tasks: Promise<unknown>[] = [];
  const deliveries: { readonly deliveryId: string; readonly sessionId: string }[] = [];
  const record = async (delivery: Promise<Delivery>): Promise<Delivery> => {
    const accepted = await delivery;
    deliveries.push({ deliveryId: accepted.deliveryId, sessionId: accepted.sessionId });
    return accepted;
  };
  const from =
    (inner: ChannelFrom<unknown>): ChannelFrom<unknown> =>
    (address) => {
      const source = inner(address);
      return {
        ...source,
        send: (message, options) => record(source.send(message, options)),
        respond: (answers, options) => record(source.respond(answers, options)),
      };
    };
  return {
    waitUntil: (next) => (task) => {
      tasks.push(Promise.resolve(task).catch(() => undefined));
      next(task);
    },
    routeArgs: (args) => ({ ...args, from: from(args.from as ChannelFrom<unknown>) }),
    async respond(response) {
      const expired = sleep(WAIT_UNTIL_TIMEOUT_MS, "expired", { ref: false });
      while (tasks.length > 0) {
        if ((await Promise.race([Promise.all(tasks.splice(0)), expired])) === "expired") break;
      }
      const headers = new Headers(response.headers);
      headers.set(EVE_DEV_DELIVERIES_HEADER, JSON.stringify(deliveries));
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      });
    },
  };
}
