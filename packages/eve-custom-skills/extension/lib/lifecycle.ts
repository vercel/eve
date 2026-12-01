import { randomUUID } from "node:crypto";

import {
  InvalidSkillTransitionError,
  SkillConflictError,
  SkillNotFoundError,
  SkillVersionNotFoundError,
} from "./errors.ts";
import type {
  SkillApplicationMode,
  SkillApprovalRequest,
  SkillAuthor,
  SkillCatalog,
  SkillHead,
  SkillLiveState,
  SkillRef,
  SkillRepository,
  SkillScope,
  SkillSummary,
  SkillValidation,
  SkillValidator,
  SkillVersionRecord,
  SkillVersionStatus,
  StoredSkill,
} from "./types.ts";
import {
  DEFAULT_LIMITS,
  defaultSkillValidator,
  normalizeSkillContent,
  normalizeSkillName,
  skillChecksum,
  validateSkill,
  type SkillLimits,
} from "./validation.ts";

const SAVE_ATTEMPTS = 5;
const UNKNOWN_AUTHOR: SkillAuthor = { principalId: null, label: "unknown" };

export interface SaveSkillInput {
  readonly name: string;
  readonly description: string;
  readonly markdown: string;
  readonly applicationMode?: SkillApplicationMode;
}

export interface SaveSkillOptions {
  readonly savedBy: SkillAuthor;
  readonly idempotencyKey?: string;
  readonly draft?: boolean;
}

export interface CommitOptions {
  readonly approved: boolean;
  readonly savedBy: SkillAuthor;
  readonly idempotencyKey?: string;
}

export interface SkillChange {
  readonly skill: StoredSkill;
  readonly previous: SkillLiveState;
}

export interface SaveResult extends SkillChange {
  readonly replayed: boolean;
}

export interface RemovedSkills {
  readonly removed: SkillRef[];
  readonly notFound: SkillRef[];
}

export interface SkillChangePlan<TResult> extends Omit<SkillApprovalRequest, "scope" | "caller"> {
  commit(options: CommitOptions): Promise<TResult>;
}

export interface HeadPlan<TResult> extends SkillChangePlan<TResult> {
  readonly head: SkillHead;
}

function versionStatus(version: number, liveVersion: number | null): SkillVersionStatus {
  if (version === liveVersion) return "active";
  if (liveVersion !== null && version < liveVersion) return "superseded";
  return "draft";
}

function liveState(head: SkillHead | null): SkillLiveState {
  return head?.liveVersion == null
    ? { version: null, applicationMode: null }
    : { version: head.liveVersion, applicationMode: head.applicationMode };
}

function materialize(version: SkillVersionRecord, head: SkillHead): StoredSkill {
  return {
    id: head.id,
    name: head.name,
    version: version.version,
    status: versionStatus(version.version, head.liveVersion),
    liveVersion: head.liveVersion,
    latestVersion: Math.max(head.latestVersion, version.version),
    description: version.description,
    instructions: version.markdown,
    applicationMode:
      version.version === head.liveVersion ? head.applicationMode : version.applicationMode,
    checksum: version.checksum,
    validation: version.validation,
    savedBy: version.savedBy,
    createdAt: version.createdAt,
  };
}

export class SkillLifecycle {
  readonly #repository: SkillRepository;
  readonly #validator: SkillValidator;
  readonly limits: SkillLimits;

  constructor(options: {
    repository: SkillRepository;
    limits?: Partial<SkillLimits>;
    validator?: SkillValidator;
  }) {
    this.#repository = options.repository;
    this.#validator = options.validator ?? defaultSkillValidator;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  #validate(
    action: "save" | "publish" | "set_mode",
    scope: SkillScope,
    input: {
      name: string;
      description: string;
      markdown: string;
      applicationMode: SkillApplicationMode;
    },
  ): Promise<SkillValidation> {
    return validateSkill(
      {
        action,
        scope,
        name: input.name,
        description: input.description,
        instructions: input.markdown,
        applicationMode: input.applicationMode,
      },
      this.limits,
      this.#validator,
    );
  }

  normalizeName(raw: string): string {
    return normalizeSkillName(raw, this.limits.maxNameLength);
  }

  async #requireHead(scope: SkillScope, name: string): Promise<SkillHead> {
    const head = await this.#repository.getHead(scope, name);
    if (!head) throw new SkillNotFoundError(name);
    return head;
  }

  async #snapshot(
    scope: SkillScope,
    name: string,
  ): Promise<{ catalog: SkillCatalog; head: SkillHead }> {
    const catalog = await this.#repository.listHeads(scope);
    const head = catalog.heads.find((candidate) => candidate.name === name);
    if (!head) throw new SkillNotFoundError(name);
    return { catalog, head };
  }

  async #retrying<T>(write: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await write();
      } catch (error) {
        if (!(error instanceof SkillConflictError) || attempt >= SAVE_ATTEMPTS) throw error;
      }
    }
  }

  async #requireVersion(
    scope: SkillScope,
    head: SkillHead,
    version: number,
  ): Promise<SkillVersionRecord> {
    const [record] = await this.#repository.getVersions(scope, [{ id: head.id, version }]);
    if (!record) throw new SkillVersionNotFoundError(head.name, version);
    return record;
  }

  async #liveSkills(scope: SkillScope, heads: readonly SkillHead[]): Promise<StoredSkill[]> {
    const live = heads.filter(
      (head): head is SkillHead & { liveVersion: number } => head.liveVersion !== null,
    );
    const versions = await this.#repository.getVersions(
      scope,
      live.map(({ id, liveVersion }) => ({ id, version: liveVersion })),
    );
    return live
      .flatMap((head, index) => {
        const version = versions[index];
        if (version) return [materialize(version, head)];
        console.warn("[custom-skills] live version is missing", {
          name: head.name,
          version: head.liveVersion,
        });
        return [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async #assertAlwaysOnCapacity(
    scope: SkillScope,
    catalog: SkillCatalog,
    name: string,
    markdown: string,
  ): Promise<void> {
    const others = (await this.#liveSkills(scope, catalog.heads)).filter(
      (skill) => skill.name !== name && skill.applicationMode === "always",
    );
    if (others.length >= this.limits.maxAlwaysOn) {
      throw new InvalidSkillTransitionError(
        `At most ${this.limits.maxAlwaysOn} skills in this scope can be always-on. Set another skill to on-demand first.`,
      );
    }
    const total = others.reduce((sum, skill) => sum + skill.instructions.length, markdown.length);
    if (total > this.limits.maxAlwaysOnCharacters) {
      throw new InvalidSkillTransitionError(
        `Always-on skill instructions can total at most ${this.limits.maxAlwaysOnCharacters} characters in this scope. Shorten this skill or set another skill to on-demand first.`,
      );
    }
  }

  async planSave(scope: SkillScope, input: SaveSkillInput): Promise<SkillChangePlan<SaveResult>> {
    const name = this.normalizeName(input.name);
    const content = normalizeSkillContent(input);
    const catalog = await this.#repository.listHeads(scope);
    const existing = catalog.heads.find((head) => head.name === name) ?? null;
    const applicationMode = input.applicationMode ?? existing?.applicationMode ?? "on-demand";
    const validation = await this.#validate("save", scope, { name, ...content, applicationMode });
    if (existing === null && catalog.heads.length >= this.limits.maxSkills) {
      throw new InvalidSkillTransitionError(
        `This scope already has ${this.limits.maxSkills} skills, the most it can hold. Remove one first.`,
      );
    }
    const activates = existing === null && validation.warnings.length === 0;
    if (activates && applicationMode === "always") {
      await this.#assertAlwaysOnCapacity(scope, catalog, name, content.markdown);
    }
    const liveBase = liveState(existing);
    const liveRecord =
      existing?.liveVersion == null
        ? null
        : await this.#requireVersion(scope, existing, existing.liveVersion);
    const live = liveRecord ? { ...liveBase, instructions: liveRecord.markdown } : liveBase;
    const version = (existing?.latestVersion ?? 0) + 1;
    return {
      action: "create",
      changesLive: activates,
      targets: [
        {
          ...(existing !== null && { id: existing.id }),
          name,
          version,
          description: content.description,
          instructions: content.markdown,
          applicationMode,
          warnings: validation.warnings,
          live,
        },
      ],
      commit: async (options) => {
        const result = await this.#repository.appendVersion(scope, {
          id: existing?.id ?? randomUUID(),
          name,
          expectedLatest: version === 1 ? null : version - 1,
          expectedRevision: catalog.revision,
          idempotencyKey: options.idempotencyKey,
          version: {
            description: content.description,
            markdown: content.markdown,
            applicationMode,
            checksum: skillChecksum(name, content.description, content.markdown),
            validation,
            savedBy: options.savedBy,
          },
          activate: activates && options.approved,
        });
        return {
          skill: materialize(result.version, result.head),
          previous: { version: liveBase.version, applicationMode: liveBase.applicationMode },
          replayed: result.replayed,
        };
      },
    };
  }

  async save(
    scope: SkillScope,
    input: SaveSkillInput,
    options: SaveSkillOptions,
  ): Promise<SaveResult> {
    return this.#retrying(async () =>
      (await this.planSave(scope, input)).commit({
        approved: options.draft !== true,
        savedBy: options.savedBy,
        ...(options.idempotencyKey !== undefined && { idempotencyKey: options.idempotencyKey }),
      }),
    );
  }

  async listLive(scope: SkillScope): Promise<StoredSkill[]> {
    return this.#liveSkills(scope, (await this.#repository.listHeads(scope)).heads);
  }

  async listSummaries(scope: SkillScope): Promise<SkillSummary[]> {
    const { heads } = await this.#repository.listHeads(scope);
    const refs = heads.flatMap((head) => [
      { id: head.id, version: head.liveVersion ?? head.latestVersion },
      { id: head.id, version: head.latestVersion },
    ]);
    const versions = await this.#repository.getVersions(scope, refs);
    return heads
      .flatMap((head, index): SkillSummary[] => {
        const shown = versions[index * 2];
        if (!shown) return [];
        const firstDraft = (head.liveVersion ?? 0) + 1;
        return [
          {
            id: head.id,
            name: head.name,
            description: shown.description,
            status: head.liveVersion === null ? "draft" : "active",
            liveVersion: head.liveVersion,
            latestVersion: head.latestVersion,
            draftVersions: Array.from(
              { length: Math.max(0, head.latestVersion - firstDraft + 1) },
              (_, offset) => firstDraft + offset,
            ),
            warningCount: versions[index * 2 + 1]?.validation.warnings.length ?? 0,
            applicationMode:
              head.liveVersion === null ? shown.applicationMode : head.applicationMode,
            updatedAt: head.updatedAt,
          },
        ];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listVersions(scope: SkillScope, name: string): Promise<StoredSkill[]> {
    const head = await this.#requireHead(scope, name);
    const versions = await this.#repository.listVersions(scope, head.id);
    return versions
      .map((version) => materialize(version, head))
      .sort((a, b) => b.version - a.version);
  }

  async planPublish(
    scope: SkillScope,
    name: string,
    target: number,
  ): Promise<HeadPlan<SkillChange>> {
    const { catalog, head } = await this.#snapshot(scope, name);
    if (head.liveVersion === target) {
      throw new InvalidSkillTransitionError(
        `Skill "${name}" version ${target} is already live. If it is not applying, check its application mode with \`set_mode\`.`,
      );
    }
    const version = await this.#requireVersion(scope, head, target);
    if (!version.validation.valid) {
      throw new InvalidSkillTransitionError(
        `Skill "${name}" version ${target} failed validation: ${version.validation.errors.join(" ")}`,
      );
    }
    await this.#validate("publish", scope, { name, ...version });
    if (version.applicationMode === "always") {
      await this.#assertAlwaysOnCapacity(scope, catalog, name, version.markdown);
    }
    return {
      head,
      action: head.liveVersion !== null && target < head.liveVersion ? "rollback" : "publish",
      changesLive: true,
      targets: [
        {
          id: head.id,
          name,
          version: version.version,
          description: version.description,
          instructions: version.markdown,
          applicationMode: version.applicationMode,
          warnings: version.validation.warnings,
          live: {
            version: head.liveVersion,
            applicationMode: head.liveVersion === null ? null : head.applicationMode,
          },
        },
      ],
      commit: async () => {
        const updated = await this.#repository.updateHead(scope, {
          id: head.id,
          liveVersion: version.version,
          applicationMode: version.applicationMode,
          expectedRevision: catalog.revision,
        });
        return { skill: materialize(version, updated), previous: liveState(head) };
      },
    };
  }

  async publish(scope: SkillScope, name: string, target: number): Promise<SkillChange> {
    return this.#retrying(async () =>
      (await this.planPublish(scope, name, target)).commit({
        approved: true,
        savedBy: UNKNOWN_AUTHOR,
      }),
    );
  }

  async planSetMode(
    scope: SkillScope,
    name: string,
    target: number,
    mode: SkillApplicationMode,
  ): Promise<HeadPlan<SkillChange>> {
    const { catalog, head } = await this.#snapshot(scope, name);
    if (head.liveVersion === null) {
      throw new InvalidSkillTransitionError(
        `Skill "${name}" has no active version. Activate a version before changing its application mode.`,
      );
    }
    if (head.liveVersion !== target) {
      throw new InvalidSkillTransitionError(
        `Skill "${name}" version ${target} is not active. The current active version is ${head.liveVersion}; review it before changing how it is applied.`,
      );
    }
    const version = await this.#requireVersion(scope, head, target);
    if (head.applicationMode !== mode) {
      await this.#validate("set_mode", scope, { name, ...version, applicationMode: mode });
      if (mode === "always") {
        await this.#assertAlwaysOnCapacity(scope, catalog, name, version.markdown);
      }
    }
    return {
      head,
      action: "set_mode",
      changesLive: head.applicationMode !== mode,
      targets: [
        {
          id: head.id,
          name,
          version: version.version,
          instructions: version.markdown,
          applicationMode: mode,
          warnings: version.validation.warnings,
          live: { version: head.liveVersion, applicationMode: head.applicationMode },
        },
      ],
      commit: async () => {
        if (head.applicationMode === mode) {
          const current = await this.#repository.listHeads(scope);
          if (current.revision !== catalog.revision) {
            throw new SkillConflictError(
              "The skills in this scope changed while this change was checked. Try again.",
            );
          }
          return { skill: materialize(version, head), previous: liveState(head) };
        }
        const updated = await this.#repository.updateHead(scope, {
          id: head.id,
          applicationMode: mode,
          expectedRevision: catalog.revision,
        });
        return { skill: materialize(version, updated), previous: liveState(head) };
      },
    };
  }

  async setMode(
    scope: SkillScope,
    name: string,
    target: number,
    mode: SkillApplicationMode,
  ): Promise<SkillChange> {
    return this.#retrying(async () =>
      (await this.planSetMode(scope, name, target, mode)).commit({
        approved: true,
        savedBy: UNKNOWN_AUTHOR,
      }),
    );
  }

  async planRemove(
    scope: SkillScope,
    requested: readonly SkillRef[],
  ): Promise<SkillChangePlan<RemovedSkills>> {
    const { heads } = await this.#repository.listHeads(scope);
    const byName = new Map(heads.map((head) => [head.name, head]));
    const live = requested.flatMap(({ name }) => {
      const head = byName.get(name);
      return head?.liveVersion == null ? [] : [{ id: head.id, version: head.liveVersion }];
    });
    const records = await this.#repository.getVersions(scope, live);
    const instructions = new Map(live.map((ref, index) => [ref.id, records[index]?.markdown]));
    const found = requested.flatMap(({ id, name }) => {
      const head = byName.get(name);
      return head?.id === id ? [{ id, name, head }] : [];
    });
    const missing = requested.filter(({ id }) => !found.some((skill) => skill.id === id));
    return {
      action: "remove",
      changesLive: found.length > 0,
      targets: found.map(({ id, name, head }) => {
        const live = {
          id: head.id,
          ...liveState(head),
          instructions: instructions.get(head.id),
        };
        return { id, name, warnings: [], live };
      }),
      commit: async () => {
        const { removed, notFound } = await this.remove(
          scope,
          found.map(({ id, name }) => ({ id, name })),
        );
        return { removed, notFound: [...missing, ...notFound] };
      },
    };
  }

  async remove(scope: SkillScope, skills: readonly SkillRef[]): Promise<RemovedSkills> {
    const result = await this.#repository.remove(scope, [...new Set(skills.map(({ id }) => id))]);
    const removed = new Set(result.removed);
    return {
      removed: skills.filter(({ id }) => removed.has(id)),
      notFound: skills.filter(({ id }) => !removed.has(id)),
    };
  }
}
