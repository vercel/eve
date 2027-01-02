import type { RunInput, SessionAuthContext } from "#channel/types.js";
import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { readInProcessRun, readRegisteredSessionMembers } from "#execution/hosts.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { invocationOwnerKey } from "#execution/invocation/metadata.js";
import { readWorkflowWorldRun } from "#hosts/runtime/workflow-run-reader.js";
import { EVE_ATTRIBUTE_VALUE_MAX_BYTES } from "#shared/normalize-attributes.js";

export const SESSION_MEMBERS_ATTRIBUTE = "$eve.session_readers";
export const SESSION_ADDRESS_ATTRIBUTE = "$eve.session_address";

export const SESSION_ADDRESS_UNRECORDED = "-";

const NO_MEMBERS = "-";
const FIRST_SESSION_MEMBERS_VERSION: readonly [number, number, number] = [1, 10, 0];
const SEMVER_PREFIX = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

export type SessionMembers =
  | {
      readonly kind: "members";
      readonly agent: string | undefined;
      readonly address: string | undefined;
      includes(auth: SessionAuthContext): boolean;
    }
  | { readonly kind: "legacy" }
  | { readonly kind: "denied" };

export function isSessionOperator(auth: SessionAuthContext): boolean {
  return (
    (auth.principalType === "local-dev" && auth.authenticator === "local-dev") ||
    (auth.principalType === "runtime" && auth.authenticator === "oidc")
  );
}

export function sessionMembersAttribute(
  input: Pick<RunInput, "audienceAuth" | "auth" | "initiatorAuth">,
): string {
  const keys = new Set<string>();
  for (const auth of [input.auth, input.audienceAuth, input.initiatorAuth]) {
    if (auth != null) keys.add(invocationOwnerKey(auth));
  }
  return keys.size === 0 ? NO_MEMBERS : [...keys].join(" ");
}

export function sessionAddressAttributes(
  continuationToken: string | undefined,
): Record<string, string> {
  if (continuationToken === undefined || continuationToken === "") return {};
  return {
    [SESSION_ADDRESS_ATTRIBUTE]:
      new TextEncoder().encode(continuationToken).length > EVE_ATTRIBUTE_VALUE_MAX_BYTES
        ? SESSION_ADDRESS_UNRECORDED
        : continuationToken,
  };
}

export async function readSessionMembers(sessionId: string): Promise<SessionMembers> {
  const inProcess = readInProcessRun(sessionId);
  if (inProcess !== undefined) {
    const attribute = inProcess.attributes[SESSION_MEMBERS_ATTRIBUTE];
    return attribute === undefined
      ? { kind: "denied" }
      : sessionMembers(attribute, inProcess.attributes);
  }
  const registered = await readRegisteredSessionMembers(sessionId);
  if (registered !== undefined) {
    const creators = new Set(
      registered.auths
        .filter((auth): auth is SessionAuthContext => auth != null)
        .map((auth) => invocationOwnerKey(auth)),
    );
    return {
      kind: "members",
      agent: registered.agent,
      address: registered.address,
      includes: (auth) => creators.has(invocationOwnerKey(auth)),
    };
  }
  const run = await readWorkflowWorldRun(sessionId, { resolveData: "none" });
  if (run === undefined) return { kind: "denied" };
  const attribute = run.attributes?.[SESSION_MEMBERS_ATTRIBUTE];
  if (attribute !== undefined) {
    return sessionMembers(attribute, run.attributes ?? {});
  }
  return isLegacySessionRun(run) ? { kind: "legacy" } : { kind: "denied" };
}

function sessionMembers(
  attribute: string,
  attributes: Readonly<Record<string, string | undefined>>,
): SessionMembers {
  const creators =
    attribute === NO_MEMBERS || attribute.length === 0
      ? new Set<string>()
      : new Set(attribute.split(" "));
  return {
    kind: "members",
    agent: attributes[SESSION_AGENT_ATTRIBUTE],
    address: attributes[SESSION_ADDRESS_ATTRIBUTE],
    includes: (auth) => creators.has(invocationOwnerKey(auth)),
  };
}

function isLegacySessionRun(run: {
  readonly attributes?: Readonly<Record<string, string | undefined>>;
  readonly expiredAt?: Date;
}): boolean {
  if (run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now()) return false;
  const type = run.attributes?.[EVE_TYPE_ATTRIBUTE];
  if (type !== "session" && type !== "subagent") return false;
  const version = run.attributes?.[EVE_VERSION_ATTRIBUTE];
  return version !== undefined && isPreMembersVersion(version);
}

function isPreMembersVersion(runVersion: string): boolean {
  const run = parseVersionCore(runVersion);
  if (run === undefined) return false;
  const installed = parseVersionCore(resolveInstalledPackageInfo().version);
  const cutoff =
    installed !== undefined && compareVersionCore(installed, FIRST_SESSION_MEMBERS_VERSION) < 0
      ? installed
      : FIRST_SESSION_MEMBERS_VERSION;
  return compareVersionCore(run, cutoff) < 0;
}

function parseVersionCore(value: string): readonly [number, number, number] | undefined {
  const match = SEMVER_PREFIX.exec(value.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersionCore(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}
