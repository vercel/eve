import { posix } from "node:path";

import { normalizeLogicalPath, stripLogicalPathExtension } from "#discover/filesystem.js";

export type ProgrammaticModuleNamespace = Readonly<Record<string, unknown>>;

export function memoizeModuleNamespaceFactories(
  namespace: ProgrammaticModuleNamespace,
): ProgrammaticModuleNamespace {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(namespace).map(([exportName, exportValue]) => {
        if (typeof exportValue !== "function") return [exportName, exportValue];
        let invocation: Promise<unknown> | undefined;
        return [
          exportName,
          new Proxy(exportValue, {
            apply(target, thisArgument, argumentsList) {
              if (argumentsList.length > 0)
                return Reflect.apply(target, thisArgument, argumentsList);
              invocation ??= Promise.resolve().then(() =>
                Reflect.apply(target, thisArgument, argumentsList),
              );
              return invocation;
            },
          }),
        ];
      }),
    ),
  );
}

export type AgentSourceOwner =
  | { readonly kind: "application" }
  | { readonly feature: string; readonly kind: "framework" }
  | {
      readonly kind: "extension";
      readonly mountId: string;
      readonly namespace: string;
      readonly packageName: string;
    };

export const extensionMountId = (nodePath: string, namespace: string): string =>
  posix.join(nodePath, "extensions", namespace);

export type AgentSourceLayer =
  | "framework-default"
  | "extension-package"
  | "extension-override"
  | "application";

export type AgentSourceForm = "derived" | "direct";

export type AgentModuleBacking =
  | {
      readonly externalDependencies: readonly string[];
      readonly mountId?: string;
      readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
      readonly kind: "filesystem";
      readonly sourcePath: string;
    }
  | {
      readonly mountId?: string;
      readonly kind: "programmatic";
      readonly moduleId: string;
      readonly registryId: string;
      readonly revision: string;
      readonly semanticRevision?: string;
    };

export type AgentSourceBacking =
  | AgentModuleBacking
  | { readonly kind: "resource"; readonly sourcePath: string };

export interface AgentSourceDescriptor {
  readonly backing: AgentSourceBacking;
  readonly form: AgentSourceForm;
  readonly layer: AgentSourceLayer;
  readonly logicalPath: string;
  readonly owner: AgentSourceOwner;
  readonly sourceId: string;
}

export interface AgentModuleCandidate extends AgentSourceDescriptor {
  readonly backing: AgentModuleBacking;
  readonly exportName?: string;
  readonly nodeId: string;
}

export interface AgentResourceCandidate extends AgentSourceDescriptor {
  readonly backing: Extract<AgentSourceBacking, { readonly kind: "resource" }>;
  readonly nodeId: string;
}

export interface AgentModuleBinding {
  readonly backing: AgentModuleBacking;
  readonly logicalPath: string;
  readonly owner: AgentSourceOwner;
}

export interface CompiledModuleBinding extends AgentModuleBinding {
  readonly usage: { readonly compile: boolean; readonly runtimeEntry: boolean };
}

export type AgentSourceCandidate = AgentModuleCandidate | AgentResourceCandidate;

export const isAgentModuleCandidate = (
  candidate: AgentSourceCandidate,
): candidate is AgentModuleCandidate => candidate.backing.kind !== "resource";

export type AgentSourceCompositionEntry =
  | {
      readonly kind: "shadowed";
      readonly source: AgentSourceDescriptor;
      readonly winnerSourceId: string;
    }
  | { readonly kind: "disabled"; readonly source: AgentSourceDescriptor };

export interface AgentSourceComposition {
  readonly entries: readonly AgentSourceCompositionEntry[];
}

export interface ComposedAgentModuleCandidates {
  readonly composition: AgentSourceComposition;
  readonly selected: ReadonlyMap<string, AgentSourceCandidate>;
}

const LAYER_PRECEDENCE: Readonly<Record<AgentSourceLayer, number>> = {
  "framework-default": 0,
  "extension-package": 1,
  "extension-override": 2,
  application: 3,
};

const FORM_PRECEDENCE: Readonly<Record<AgentSourceForm, number>> = { derived: 0, direct: 1 };

export function composeAgentModuleCandidates(
  candidates: readonly AgentSourceCandidate[],
): ComposedAgentModuleCandidates {
  const bySlot = new Map<string, AgentSourceCandidate[]>();
  const sourceIds = new Set<string>();
  for (const candidate of candidates) {
    if (sourceIds.has(candidate.sourceId)) {
      throw new Error(
        `Agent source id "${candidate.sourceId}" is declared more than once in node "${candidate.nodeId}".`,
      );
    }
    sourceIds.add(candidate.sourceId);
    const slot = canonicalSourceSlot(candidate.logicalPath);
    const list = bySlot.get(slot);
    if (list === undefined) bySlot.set(slot, [candidate]);
    else list.push(candidate);
  }

  const selected = new Map<string, AgentSourceCandidate>();
  const entries: AgentSourceCompositionEntry[] = [];
  for (const [slot, slotCandidates] of [...bySlot].sort(([a], [b]) => a.localeCompare(b))) {
    const seen = new Set<string>();
    for (const c of slotCandidates) {
      const key = `${c.layer}:${c.form}`;
      if (seen.has(key)) {
        throw new Error(
          `Agent source slot "${slot}" has more than one ${c.layer} ${c.form} candidate.`,
        );
      }
      seen.add(key);
    }
    const ordered = [...slotCandidates].sort(
      (a, b) =>
        LAYER_PRECEDENCE[b.layer] - LAYER_PRECEDENCE[a.layer] ||
        FORM_PRECEDENCE[b.form] - FORM_PRECEDENCE[a.form],
    );
    const [winner, ...losers] = ordered;
    selected.set(slot, winner!);
    for (const loser of losers) {
      entries.push({
        kind: "shadowed",
        source: describeAgentSourceCandidate(loser),
        winnerSourceId: winner!.sourceId,
      });
    }
  }
  return { composition: { entries: Object.freeze(entries) }, selected };
}

export function disableComposedCandidate(input: {
  readonly allowUnmatched?: boolean;
  readonly candidate: AgentSourceCandidate;
  readonly composed: ComposedAgentModuleCandidates;
}): ComposedAgentModuleCandidates {
  const slot = canonicalSourceSlot(input.candidate.logicalPath);
  const selected = new Map(input.composed.selected);
  if (selected.get(slot)?.sourceId !== input.candidate.sourceId) {
    throw new Error(`Only the selected source for "${slot}" can disable that slot.`);
  }
  const replaced = input.composed.composition.entries.some(
    (entry) => entry.kind === "shadowed" && entry.winnerSourceId === input.candidate.sourceId,
  );
  if (!replaced && input.allowUnmatched !== true) {
    throw new Error(
      `Source "${input.candidate.logicalPath}" disables a slot with no lower-precedence source.`,
    );
  }
  selected.delete(slot);
  return {
    composition: {
      entries: Object.freeze([
        ...input.composed.composition.entries,
        { kind: "disabled" as const, source: describeAgentSourceCandidate(input.candidate) },
      ]),
    },
    selected,
  };
}

export const createAgentModuleBinding = (candidate: AgentModuleCandidate): AgentModuleBinding =>
  Object.freeze({
    backing: candidate.backing,
    logicalPath: candidate.logicalPath,
    owner: candidate.owner,
  });

export function canonicalSourceSlot(logicalPath: string): string {
  const normalized = normalizeLogicalPath(logicalPath);
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    posix.normalize(normalized) !== normalized
  ) {
    throw new Error(`Agent source logical path "${logicalPath}" is invalid.`);
  }
  const stripped = stripLogicalPathExtension(normalized);
  const connMatch = stripped.match(/^connections\/([^/]+)\/connection$/);
  if (connMatch !== null) return `connections/${connMatch[1]!}`;
  if (stripped === "sandbox/sandbox") return "sandbox";
  const skillMatch = stripped.match(/^skills\/([^/]+)\/SKILL$/);
  if (skillMatch !== null) return `skills/${skillMatch[1]!}`;
  return stripped;
}

export const describeAgentSourceCandidate = (
  candidate: AgentSourceCandidate,
): AgentSourceDescriptor =>
  Object.freeze({
    backing: candidate.backing,
    form: candidate.form,
    layer: candidate.layer,
    logicalPath: candidate.logicalPath,
    owner: candidate.owner,
    sourceId: candidate.sourceId,
  });
