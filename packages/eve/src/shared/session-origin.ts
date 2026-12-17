import { EveError } from "#shared/eve-error.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export const ORIGIN_PRINCIPAL_ATTRIBUTE = "origin_principal";
export const ORIGIN_PRINCIPAL_KIND_ATTRIBUTE = "origin_principal_kind";
export const ORIGIN_HOPS_ATTRIBUTE = "origin_hops";

export const DEFAULT_ORIGIN_MAX_HOPS = 8;

export const ORIGIN_PRINCIPAL_KINDS = ["person", "agent", "service", "unknown"] as const;

export type OriginPrincipalKind = (typeof ORIGIN_PRINCIPAL_KINDS)[number];

export interface SessionOrigin {
  readonly principal: string;
  readonly kind: OriginPrincipalKind;
  readonly hops: number;
}

type Attributes = SessionAuthContext["attributes"];

function parseHops(attributes: Attributes): number | undefined {
  const raw = attributes[ORIGIN_HOPS_ATTRIBUTE];
  if (raw === undefined) {
    const principal = attributes[ORIGIN_PRINCIPAL_ATTRIBUTE];
    return typeof principal === "string" && principal.length > 0
      ? Number.POSITIVE_INFINITY
      : undefined;
  }
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return Number.POSITIVE_INFINITY;
  const hops = Number(raw);
  return Number.isSafeInteger(hops) ? hops : Number.POSITIVE_INFINITY;
}

export function readSessionOrigin(auth: SessionAuthContext | null): SessionOrigin | null {
  if (auth === null) return null;
  const principal = auth.attributes[ORIGIN_PRINCIPAL_ATTRIBUTE];
  if (typeof principal !== "string" || principal.length === 0) return null;
  const kind = auth.attributes[ORIGIN_PRINCIPAL_KIND_ATTRIBUTE];
  return {
    principal,
    kind: ORIGIN_PRINCIPAL_KINDS.find((known) => known === kind) ?? "unknown",
    hops: parseHops(auth.attributes) ?? Number.POSITIVE_INFINITY,
  };
}

export function sessionOriginAttributes(origin: SessionOrigin): Record<string, string> {
  if (!Number.isSafeInteger(origin.hops) || origin.hops < 0) {
    throw new RangeError(`Origin hops must be a non-negative integer, got ${origin.hops}.`);
  }
  if (origin.principal.length === 0) {
    throw new RangeError("Origin principal must be a non-empty string.");
  }
  return {
    [ORIGIN_PRINCIPAL_ATTRIBUTE]: origin.principal,
    [ORIGIN_PRINCIPAL_KIND_ATTRIBUTE]: origin.kind,
    [ORIGIN_HOPS_ATTRIBUTE]: String(origin.hops),
  };
}

export function originHopLimitReached(
  auth: SessionAuthContext | null | undefined,
  maxOriginHops: number = DEFAULT_ORIGIN_MAX_HOPS,
): boolean {
  if (auth === null || auth === undefined) return false;
  const hops = parseHops(auth.attributes);
  return hops !== undefined && hops >= maxOriginHops;
}

export class SessionOriginHopLimitError extends EveError {
  static override readonly errorName = "SessionOriginHopLimitError";
  declare readonly code: "origin_hop_limit_reached";

  readonly maxOriginHops: number;

  constructor(maxOriginHops: number) {
    super(
      "origin_hop_limit_reached",
      `The wake was dropped: it has already passed through ${maxOriginHops} agent-to-agent hops.`,
    );
    this.maxOriginHops = maxOriginHops;
  }
}
