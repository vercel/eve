import { z } from "#compiled/zod/index.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger, logError } from "#internal/logging.js";

const log = createLogger("channel.forwarded-principal");
export const FORWARDED_BY_ATTRIBUTE = "eve:forwarded-by";

export interface ForwardedPrincipal {
  readonly current: SessionAuthContext;
  readonly initiator?: SessionAuthContext;
}

/** What a forwarder asks the receiving deployment to adopt, passed to {@link TrustedForwarders}. */
export interface ForwardedAssertion {
  /** Session principals asserted by the forwarder, stamped with {@link FORWARDED_BY_ATTRIBUTE}. */
  readonly principal?: {
    readonly current: SessionAuthContext;
    readonly initiator: SessionAuthContext;
  };
}

/** Authorizes a transport-authenticated forwarder to supply eve delegation context. */
export type TrustedForwarders = (
  forwarder: SessionAuthContext,
  assertion: ForwardedAssertion,
) => boolean | Promise<boolean>;

type ForwardedPrincipalParseResult =
  | { readonly forwardedPrincipal: ForwardedPrincipal; readonly ok: true }
  | { readonly cause: unknown; readonly message: string; readonly ok: false };

type ResolvedForwardedPrincipal =
  | { readonly accepted: false; readonly auth: SessionAuthContext }
  | {
      readonly accepted: true;
      readonly auth: SessionAuthContext;
      readonly initiatorAuth: SessionAuthContext;
    };

const contextSchema = z
  .object({
    attributes: z
      .record(z.string(), z.union([z.string(), z.array(z.string()).readonly()]))
      .readonly(),
    authenticator: z.string().min(1),
    issuer: z.string().min(1).optional(),
    principalId: z.string().min(1),
    principalType: z.string().min(1),
    subject: z.string().min(1).optional(),
  })
  .strict();

const forwardedPrincipalSchema = z
  .object({ current: contextSchema, initiator: contextSchema.optional() })
  .strict();

export async function resolveForwardedPrincipal(input: {
  readonly trustedForwarders: TrustedForwarders | undefined;
  readonly forwarder: SessionAuthContext;
  readonly payload: Record<string, unknown>;
}): Promise<ResolvedForwardedPrincipal | Response> {
  const value = input.payload.forwardedPrincipal;
  if (value === undefined) return { accepted: false, auth: input.forwarder };
  if (input.trustedForwarders === undefined) {
    return Response.json(
      { error: "This deployment does not accept a forwarded principal.", ok: false },
      { status: 403 },
    );
  }
  const parsed = parseForwardedPrincipal(value);
  if (!parsed.ok) return Response.json({ error: parsed.message, ok: false }, { status: 400 });

  const current = stampForwardedBy(parsed.forwardedPrincipal.current, input.forwarder.principalId);
  const initiator =
    parsed.forwardedPrincipal.initiator === undefined
      ? current
      : stampForwardedBy(parsed.forwardedPrincipal.initiator, input.forwarder.principalId);

  let accepted: boolean;
  try {
    accepted = await input.trustedForwarders(input.forwarder, {
      principal: { current, initiator },
    });
  } catch (error) {
    const errorId = logError(log, "trustedForwarders handler failed", error, {
      forwarder: input.forwarder.principalId,
    });
    return Response.json(
      { error: "trustedForwarders handler failed.", errorId, ok: false },
      { status: 500 },
    );
  }
  if (!accepted) {
    return Response.json(
      { error: "Caller is not authorized to assert a forwarded principal.", ok: false },
      { status: 403 },
    );
  }
  return { accepted: true, auth: current, initiatorAuth: initiator };
}

export function parseForwardedPrincipal(value: unknown): ForwardedPrincipalParseResult {
  const parsed = forwardedPrincipalSchema.safeParse(value);
  if (parsed.success) {
    const current = toSessionAuthContext(parsed.data.current);
    return {
      forwardedPrincipal:
        parsed.data.initiator === undefined
          ? { current }
          : { current, initiator: toSessionAuthContext(parsed.data.initiator) },
      ok: true,
    };
  }
  const messages = parsed.error.issues.map(
    (i) =>
      `${i.path.length === 0 ? "forwardedPrincipal" : `forwardedPrincipal.${i.path.join(".")}`}: ${i.message}`,
  );
  return {
    cause: parsed.error,
    message: `Invalid forwardedPrincipal metadata: ${messages.join("; ")}`,
    ok: false,
  };
}

export function stampForwardedBy(
  context: SessionAuthContext,
  forwardedBy: string,
): SessionAuthContext {
  return {
    ...context,
    attributes: { ...context.attributes, [FORWARDED_BY_ATTRIBUTE]: forwardedBy },
  };
}

function toSessionAuthContext(parsed: z.infer<typeof contextSchema>): SessionAuthContext {
  return {
    attributes: parsed.attributes,
    authenticator: parsed.authenticator,
    principalId: parsed.principalId,
    principalType: parsed.principalType,
    ...(parsed.issuer !== undefined && { issuer: parsed.issuer }),
    ...(parsed.subject !== undefined && { subject: parsed.subject }),
  };
}
