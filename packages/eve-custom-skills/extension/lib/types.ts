import type { ConversationContext, SessionAuthContext, SessionInfo } from "eve/context";

export type SkillVersionStatus = "active" | "draft" | "superseded";

/** How a live version applies: `always` in the prompt, `on-demand` advertised for loading, `deferred` until a search finds it. */
export type SkillApplicationMode = "always" | "on-demand" | "deferred";

export const SKILL_APPLICATION_MODES = ["always", "on-demand", "deferred"] as const;

/** What validation found. Errors block a save; warnings keep a first version in draft. */
export interface SkillValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** Who saved a version, for audit. */
export interface SkillAuthor {
  readonly principalId: string | null;
  readonly label: string;
}

/** A set of skills that apply together, such as one person's skills or a channel's shared ones. */
export interface SkillScope {
  /** What the model passes as `scope`, unique among a turn's scopes. */
  readonly name: string;
  /** Where the scope's skills are stored, unique per owner across every scope. */
  readonly key: string;
  /** Who the skills are for, as the model and approval cards name them. */
  readonly label: string;
  /** Whether more than one person shares the scope; the default approval rule asks before a shared live change. */
  readonly shared: boolean;
  /** Lists and loads the scope's skills but refuses every change. */
  readonly readOnly?: boolean;
  /** Prefix for the names the scope's skills load under. Skill names never contain `_`, so prefixes can't collide. */
  readonly loadPrefix?: string;
  /** Anything a custom repository needs to address the scope. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** What a scope resolver reads: the session, the turn, and where the conversation happens. */
export interface SkillScopeContext {
  readonly session: Pick<SessionInfo, "id" | "auth" | "parent">;
  readonly turn?: { readonly id: string };
  readonly conversation?: ConversationContext;
}

/** The scopes whose skills apply on a turn, in precedence order; runs before every model and tool call. */
export type SkillScopeResolver = (
  ctx: SkillScopeContext,
) => readonly SkillScope[] | Promise<readonly SkillScope[]>;

/** A skill's stable ID and its name in the scope. */
export interface SkillRef {
  readonly id: string;
  readonly name: string;
}

/** One saved version of a skill, with its status relative to the live version. */
export interface StoredSkill
  extends Omit<SkillVersionRecord, "markdown">, Omit<SkillHead, "updatedAt"> {
  readonly instructions: string;
  readonly status: SkillVersionStatus;
}

export type SkillSummary = Pick<
  StoredSkill,
  "id" | "name" | "description" | "liveVersion" | "latestVersion" | "applicationMode"
> & {
  readonly status: "active" | "draft";
  readonly draftVersions: readonly number[];
  readonly warningCount: number;
  readonly updatedAt: string;
};

/** What a skill's live version was before a change. */
export interface SkillLiveState {
  readonly version: number | null;
  readonly applicationMode: SkillApplicationMode | null;
}

interface SkillChangeBase {
  readonly scope: SkillScope;
  readonly actor: SessionAuthContext | null;
  readonly approvedBy?: SessionAuthContext;
  readonly sessionId: string;
}

/** A successful change, for audit logs or mirroring an inventory. */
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

export type SkillChangeDetail = OmitChange<SkillChangeEvent>;

type OmitChange<Event> = Event extends SkillChangeEvent
  ? Omit<Event, "scope" | "actor" | "approvedBy" | "sessionId">
  : never;

/** What a change does; `rollback` is a `publish` of a version older than the live one. */
export type SkillAction = "create" | "publish" | "rollback" | "set_mode" | "remove";

/** One skill a change affects, as the approval rule and card see it. */
export interface SkillApprovalTarget {
  /** Absent when the change creates the skill. */
  readonly id?: string;
  readonly name: string;
  /** Absent for `remove`. */
  readonly version?: number;
  readonly description?: string;
  readonly instructions?: string;
  readonly applicationMode?: SkillApplicationMode;
  readonly warnings: readonly string[];
  readonly live: SkillLiveState & { readonly instructions?: string };
}

/** A pending change, for the approval rule. */
export interface SkillApprovalRequest {
  readonly action: SkillAction;
  readonly scope: SkillScope;
  readonly caller: SessionAuthContext | null;
  /** Whether the change alters what applies on later turns. */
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
  readonly action: "save" | "publish" | "set_mode";
  readonly scope: SkillScope;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly applicationMode: SkillApplicationMode;
}

/** What a validator found; errors reject with a message the model sees, warnings keep a first version in draft. */
export interface SkillValidationResult {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

/** Checks a skill's description and instructions, replacing the built-in content rules. */
export type SkillValidator = (
  input: SkillValidationInput,
) => SkillValidationResult | Promise<SkillValidationResult>;

/** A skill's state without any version body; `name` is unique within the scope. */
export interface SkillHead {
  readonly id: string;
  readonly name: string;
  readonly liveVersion: number | null;
  readonly latestVersion: number;
  readonly applicationMode: SkillApplicationMode;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One immutable saved version. */
export interface SkillVersionRecord {
  readonly version: number;
  readonly description: string;
  readonly markdown: string;
  readonly applicationMode: SkillApplicationMode;
  readonly checksum: string;
  readonly validation: SkillValidation;
  readonly savedBy: SkillAuthor;
  readonly createdAt: string;
}

/** One version to read in a batch. */
export interface SkillVersionRef {
  readonly id: string;
  readonly version: number;
}

/** Every skill in a scope, and the scope's revision when it was read. */
export interface SkillCatalog {
  readonly heads: readonly SkillHead[];
  /** Changes whenever any skill in the scope changes, or `null` when it was never written. */
  readonly revision: string | null;
}

/** A change to a skill's head; omitted fields stay as they are. */
export interface SkillHeadUpdate {
  readonly id: string;
  readonly liveVersion?: number;
  readonly applicationMode?: SkillApplicationMode;
  readonly expectedRevision?: string | null;
}

export interface AppendVersionRequest {
  /** The skill's ID. Never reuse an ID, even after removal, because approvals bind to it. */
  readonly id: string;
  /** Unique within the scope; a taken name rejects with `SkillConflictError`. */
  readonly name: string;
  /** The latest version the caller saw, or `null` when the skill must not exist yet. */
  readonly expectedLatest: number | null;
  /** A repeated append with the same key returns the version it saved. */
  readonly idempotencyKey?: string;
  readonly expectedRevision?: string | null;
  readonly version: Omit<SkillVersionRecord, "version" | "createdAt">;
  /** Whether the new version goes live, which also sets the head's mode to the version's. */
  readonly activate: boolean;
}

export interface AppendVersionResult {
  readonly head: SkillHead;
  readonly version: SkillVersionRecord;
  readonly replayed: boolean;
}

export interface RemoveSkillsResult {
  readonly removed: readonly string[];
  readonly notFound: readonly string[];
}

/**
 * Where custom skills live. The lifecycle runs on top of this interface. Storage
 * failures reject; they never read as empty. Versions are numbered 1, 2, 3…
 * with no gaps, and a stale `expectedRevision` or `expectedLatest` rejects with
 * `SkillConflictError` so concurrent changes can't exceed the limits.
 */
export interface SkillRepository {
  /** Every skill in the scope, with the scope's revision. */
  listHeads(scope: SkillScope): Promise<SkillCatalog>;
  getHead(scope: SkillScope, name: string): Promise<SkillHead | null>;
  /** Every version of a skill, oldest first. */
  listVersions(scope: SkillScope, id: string): Promise<SkillVersionRecord[]>;
  /** The requested versions, in request order, with `null` for any that don't exist. */
  getVersions(
    scope: SkillScope,
    refs: readonly SkillVersionRef[],
  ): Promise<Array<SkillVersionRecord | null>>;
  appendVersion(scope: SkillScope, request: AppendVersionRequest): Promise<AppendVersionResult>;
  /** Rejects with `SkillNotFoundError` when the skill doesn't exist. */
  updateHead(scope: SkillScope, update: SkillHeadUpdate): Promise<SkillHead>;
  /** Deletes skills with every version. */
  remove(scope: SkillScope, ids: readonly string[]): Promise<RemoveSkillsResult>;
  /** Every scope that has held skills, as it was last written; optional for repositories that can't enumerate scopes. */
  listScopes?(): Promise<SkillScope[]>;
}
