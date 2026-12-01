import { z } from "#compiled/zod/index.js";
import type { SessionCallback } from "#channel/types.js";
import { createEveCallbackRoutePath } from "#protocol/routes.js";
import { normalizePublicEveRoutePath } from "#shared/eve-route-path.js";
import { isLocalDevelopmentServer } from "#internal/application/dev-environment.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";

type SessionCallbackParseResult =
  | { readonly callback: SessionCallback; readonly ok: true }
  | { readonly cause: unknown; readonly message: string; readonly ok: false };

const sessionCallbackSchema = z
  .object({
    callId: z.string().min(1),
    subagentName: z.string().min(1),
    token: z.string().min(1),
    url: z.string().min(1),
  })
  .strict()
  .superRefine((callback, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message, path: ["url"] });
    let url: URL;
    try {
      url = new URL(callback.url);
    } catch {
      issue("Callback url must be absolute.");
      return;
    }
    if (readCallbackUrlToken(url) !== callback.token) {
      issue("Callback url token must match callback token.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      issue("Callback url must use http or https.");
    }
    if (isBlockedDestinationHost(url.hostname, { allowLoopback: isLocalDevelopmentServer() })) {
      issue(
        "Callback url host must not be a loopback, private, link-local, or reserved address. Loopback is allowed only on local development servers.",
      );
    }
  });

export function parseSessionCallback(value: unknown): SessionCallbackParseResult {
  const parsed = sessionCallbackSchema.safeParse(value);
  if (parsed.success) return { callback: parsed.data, ok: true };
  const messages = parsed.error.issues.map(
    (i) => `${i.path.length === 0 ? "callback" : `callback.${i.path.join(".")}`}: ${i.message}`,
  );
  return {
    cause: parsed.error,
    message: `Invalid callback metadata: ${messages.join("; ")}`,
    ok: false,
  };
}

function readCallbackUrlToken(url: URL): string | null {
  const tokenPrefix = createEveCallbackRoutePath("");
  const pathname = normalizePublicEveRoutePath(url.pathname);
  const idx = pathname.lastIndexOf(tokenPrefix);
  if (idx === -1) return null;
  const encoded = pathname.slice(idx + tokenPrefix.length);
  if (!encoded || encoded.includes("/")) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
