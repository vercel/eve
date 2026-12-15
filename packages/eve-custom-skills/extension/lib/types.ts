import type { ConversationContext, SessionAuthContext, SessionInfo } from "eve/context";

export type SkillVersionStatus = "active" | "draft" | "superseded";

/**
 * How a skill version applies when it is live. `always` injects it into the
 * system prompt every turn, `on-demand` advertises it for loading, and
 * `deferred` keeps it out of the prompt until `eve__search` finds it.
 */
export type SkillApplicationMode = "always" | "on-demand" | "deferred";

export const SKILL_APPLICATION_MODES = ["always", "on-demand", "deferred"] as const;

/** What validation found in a version. Errors block a save; warnings hold a first version in draft. */
export interface SkillValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** Who saved a version, for audit. */
export interface SkillAuthor {
  /** The saver's eve principal, or `null` when the session had none. */
  readonly principalId: string | null;
  /** A readable name: email, user name, or principal. */
  readonly label: string;
}

/**
 * A set of skills that apply together, such as one person's skills or the
 * skills everyone in a Slack channel shares.
 */
export interface SkillScope {
  /**
   * What the model passes as `scope` to the lifecycle tools, such as
   * `personal` or `channel`. Unique among the scopes of one turn.
   */
  readonly name: string;
  /**
   * Where the scope's skills are stored, unique per owner across every scope,
   * such as `user:<principal>` or `space:<space id>`. The built-in repository
   * hashes it, so any string works.
   */
  readonly key: string;
  /**
   * Distinguishes per-turn skill projections that share a storage `key` — for
   * example, when a shared scope filters skills by caller or consent state, or
   * when consent changes mid-turn. Defaults to `key`. Never affects where
   * skills are stored.
   */
  readonly cacheKey?: string;
  /** Who the skills are for, as the model and approval cards name them: `you`, `everyone in this channel`. */
  readonly label: string;
  /**
   * Whether more than one person shares the scope. The default approval rule
   * asks before a change goes live in a shared scope. Non-shared scopes are
   * also withheld from per-turn prompt and skill projection while another
   * person's message steers the turn.
   */
  readonly shared: boolean;
  /** Lists and loads the scope's skills but refuses every change. */
  readonly readOnly?: boolean;
  /**
   * Prefix for the names the scope's on-demand skills load under: with
   * `channel`, skill `deploy` loads as `channel_deploy`. Skill names never
   * contain `_`, so a prefixed name can't collide with another scope's. Use
   * lowercase letters, digits, and hyphens. At most one scope of a turn may
   * omit it.
   */
  readonly loadPrefix?: string;
  /**
   * Filters which live skills from this scope are projected into the model's
   * prompt and loadable skills on this turn. Lifecycle checks (name uniqueness,
   * scope limits, `list`, `read`) still see the scope's full catalog. Pair with
   * `cacheKey` whenever the filter result varies across callers or within a
   * turn (such as mid-turn consent).
   */
  readonly filter?: (skill: StoredSkill) => boolean;
  /** Anything a custom repository needs to address the scope, such as a tenant ID. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * What a scope resolver reads: the session, the turn the scopes apply to, and
 * where the conversation happens. `session.parent` is present in a delegated
 * session, such as a subagent's.
 */
export interface SkillScopeContext {
  readonly session: Pick<SessionInfo, "id" | "auth" | "parent">;
  /**
   * The turn being run, so per-turn state such as the persona a turn speaks
   * as can choose its scopes. Absent before a session's first turn.
   */
  readonly turn?: { readonly id: string };
  readonly conversation?: ConversationContext;
}

/**
 * The scopes whose skills apply on a turn, in precedence order. The first
 * scope that isn't shared is the default for lifecycle tools. Runs before every model call and tool call,
 * so keep it fast.
 */
export type SkillScopeResolver = (
  ctx: SkillScopeContext,
) => readonly SkillScope[] | Promise<readonly SkillScope[]>;

/** A skill's stable ID and its name in the scope. */
export interface SkillRef {
  readonly id: string;
  readonly name: string;
}

/** One saved version of a skill, with its status relative to the live version. */
export interface StoredSkill {
  /** The skill's stable ID, the same across every version. */
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly status: SkillVersionStatus;
  readonly liveVersion: number | null;
  readonly latestVersion: number;
  readonly description: string;
  readonly instructions: string;
  /** How this version applies when it is live. For the live version, the current mode. */
  readonly applicationMode: SkillApplicationMode;
  /** Optional labels for grouping or filtering skills. */
  readonly tags?: readonly string[];
  /** Opaque host-owned metadata stored with the skill or version. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly checksum: string;
  readonly validation: SkillValidation;
  readonly savedBy: SkillAuthor;
  readonly createdAt: string;
}

export interface SkillSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: "active" | "draft";
  readonly liveVersion: number | null;
  readonly latestVersion: number;
  readonly draftVersions: readonly number[];
  readonly warningCount: number;
  readonly applicationMode: SkillApplicationMode;
  readonly tags?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

/** What a skill's live version was before a change. */
export interface SkillLiveState {
  readonly version: number | null;
  readonly applicationMode: SkillApplicationMode | null;
}

interface SkillChangeBase {
  readonly scope: SkillScope;
  /** Who asked for the change. */
  readonly actor: SessionAuthContext | null;
  /** Who approved it, when a person did. */
  readonly approvedBy?: SessionAuthContext;
  readonly sessionId: string;
}

/**
 * A successful change, for audit logs or mirroring an inventory. `saved` is a
 * new version, `published` makes a version live (including a rollback), and
 * `mode` changes how the live version applies.
 */
export type SkillChangeEvent =
  | (SkillChangeBase & {
      readonly kind: "saved" | "published" | "mode";
      readonly skill: StoredSkill;
      readonly previous: SkillLiveState;
    })
  | (SkillChangeBase & {
      readonly kind: "removed";
      readonly skills: readonly SkillRef[];
    });

/**
 * What a change does. `rollback` is a `publish` of a version older than the
 * live one, named apart so approval rules and cards can treat it differently.
 */
export type SkillAction = "create" | "publish" | "rollback" | "set_mode" | "remove";

/** One skill a change affects, as the approval rule and card see it. */
export interface SkillApprovalTarget {
  /** The skill's ID. Absent when the change creates the skill. */
  readonly id?: string;
  readonly name: string;
  /** The version the change saves or makes live. Absent for `remove`. */
  readonly version?: number;
  readonly description?: string;
  readonly instructions?: string;
  readonly applicationMode?: SkillApplicationMode;
  readonly warnings: readonly string[];
  /** What is live now. */
  readonly live: SkillLiveState & { readonly instructions?: string };
}

/** A pending change, for the approval rule. */
export interface SkillApprovalRequest {
  readonly action: SkillAction;
  readonly scope: SkillScope;
  readonly caller: SessionAuthContext | null;
  /**
   * Whether the change alters what applies on later turns. A draft save
   * doesn't; publishing, a mode change, a first version that goes live, and a
   * removal do.
   */
  readonly changesLive: boolean;
  readonly targets: readonly SkillApprovalTarget[];
}

/** `allow` runs the change, `ask` waits for a person, `{ deny }` refuses with a reason the model sees. */
export type SkillApprovalDecision = "allow" | "ask" | { readonly deny: string };

/** Decides whether a change to custom skills runs, asks a person, or is refused. */
export type SkillApprovalRule = (
  request: SkillApprovalRequest,
) => SkillApprovalDecision | Promise<SkillApprovalDecision>;

/** What a validator checks: a version's content, the mode it would apply in, and why. */
export interface SkillValidationInput {
  /**
   * `save` checks a new version. `publish` checks a version about to go live,
   * including on rollback, and `set_mode` checks the live version in a new mode.
   */
  readonly action: "save" | "publish" | "set_mode";
  readonly scope: SkillScope;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly applicationMode: SkillApplicationMode;
}

/**
 * What a validator found. Errors reject the change with a message the model
 * sees; warnings keep a first version in draft and show on the approval card.
 */
export interface SkillValidationResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Checks a skill's description and instructions. Replaces the built-in
 * content rules: the routing-description requirement and the warnings for
 * instructions that try to override higher-priority rules. Required fields,
 * size limits, and control characters are always checked.
 */
export type SkillValidator = (
  input: SkillValidationInput,
) => SkillValidationResult | Promise<SkillValidationResult>;
