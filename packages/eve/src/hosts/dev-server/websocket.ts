import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

import type { WebSocketRouteHooks } from "#channel/routes.js";

export interface CrosswsNodeAdapter {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void | Promise<void>;
  closeAll?(code?: number, data?: string): void;
}

export async function createCrosswsNodeAdapter(
  resolveHooks: (request: Request) => Promise<WebSocketRouteHooks>,
): Promise<CrosswsNodeAdapter> {
  const localRequire = createRequire(import.meta.url);
  const nitroRequire = createRequire(localRequire.resolve("nitro"));
  const { default: nodeAdapter } = (await import(
    pathToFileURL(nitroRequire.resolve("crossws/adapters/node")).href
  )) as {
    default: (options: {
      resolve: (info: {
        readonly req?: Request;
        readonly url: string;
        readonly headers?: Headers | Record<string, string | string[] | undefined>;
      }) => Promise<WebSocketRouteHooks>;
    }) => CrosswsNodeAdapter;
  };
  return nodeAdapter({
    async resolve(info) {
      if (info.req instanceof Request) return await resolveHooks(info.req);
      let headers: Headers;
      if (info.headers instanceof Headers) {
        headers = new Headers(info.headers);
      } else {
        headers = new Headers();
        for (const [name, value] of Object.entries(info.headers ?? {})) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else if (value !== undefined) {
            headers.set(name, value);
          }
        }
      }
      return await resolveHooks(new Request(info.url, { headers }));
    },
  });
}
