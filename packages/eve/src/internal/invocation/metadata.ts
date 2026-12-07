import { createHash } from "node:crypto";

import { principalIdentity } from "#channel/principal-identity.js";
import type { ExternalInvocation, SessionAuthContext } from "#shared/session-types.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
} from "#internal/invocation/attributes.js";

export { INVOCATION_OWNER_ATTRIBUTE, INVOCATION_TOKEN_ATTRIBUTE };

export function invocationOwnerKey(auth: SessionAuthContext | null): string {
  const identity = auth === null ? ["anonymous"] : principalIdentity(auth);
  return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
}

export function buildInvocationAttributes(
  metadata: ExternalInvocation,
): Readonly<Record<string, string>> {
  return {
    [INVOCATION_OWNER_ATTRIBUTE]: metadata.ownerKey,
    [INVOCATION_TOKEN_ATTRIBUTE]: metadata.continuationToken,
  };
}
