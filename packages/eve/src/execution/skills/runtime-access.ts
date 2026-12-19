import {
  readActiveContextKey,
  updateActiveVirtualContext,
  type AlsContext,
} from "#context/container.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { PendingSkillLoadKey } from "#context/keys.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { CatalogSkill, SkillLoadProvenance } from "#shared/step-catalog.js";

export interface AuthoredSkillsSnapshot {
  readonly entries: ReadonlyMap<string, CatalogSkill>;
  readonly record?: readonly HarnessModelMessage[];
  readonly skillRoot?: string;
}

const EMPTY_SKILLS: ReadonlyMap<string, CatalogSkill> = new Map();
const EMPTY_SNAPSHOT: AuthoredSkillsSnapshot = Object.freeze({ entries: EMPTY_SKILLS });

export const AuthoredSkillsKey = /*#__PURE__*/ new ContextKey<AuthoredSkillsSnapshot>(
  "eve.internal.authoredSkills",
);

export function writeAuthoredSkills(
  ctx: Pick<ContextReader, "get"> | AlsContext,
  snapshot: AuthoredSkillsSnapshot,
): void {
  if ("setVirtualContext" in ctx && typeof ctx.setVirtualContext === "function") {
    ctx.setVirtualContext(AuthoredSkillsKey, snapshot);
  }
}

export function readAuthoredSkills(ctx?: Pick<ContextReader, "get">): AuthoredSkillsSnapshot {
  const snapshot =
    ctx !== undefined ? ctx.get(AuthoredSkillsKey) : readActiveContextKey(AuthoredSkillsKey);
  return snapshot ?? EMPTY_SNAPSHOT;
}

export function recordSkillLoadProvenance(callId: string, provenance: SkillLoadProvenance): void {
  updateActiveVirtualContext(PendingSkillLoadKey, (current) => {
    const pending = current ?? new Map<string, SkillLoadProvenance>();
    pending.set(callId, provenance);
    return pending;
  });
}
