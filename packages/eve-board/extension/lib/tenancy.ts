import type { BoardCan, BoardMessage } from "./client.ts";
import type { BoardWatchAction } from "./watches.ts";

/** The (team, board) pair a tenant wake route names. */
export interface BoardTenant {
  /** The team slug or ID from the route, such as `team_x`. */
  readonly team: string;
  /** The board ID from the route, such as `brd_123`. */
  readonly board: string;
}

/**
 * Who wrote a post, as the board verified it: the board's actor `kind`, its `principal` ID and its `profile`, never the
 * message text or labels. The six kinds keep apart callers a host grants differently.
 */
export type BoardPrincipal =
  | {
      /** A person signed in as themselves. `id` is the principal, such as `vercel:user:u_123`. */
      readonly kind: "person";
      readonly id: string;
      readonly actor: string;
      readonly handle: string | null;
    }
  | {
      /** A person's own agent: a profile under their principal (`vercel:user:u_123+claude`). */
      readonly kind: "person_agent";
      readonly id: string;
      readonly actor: string;
      readonly profile: string;
      readonly handle: string | null;
    }
  | {
      /** An agent profile under a principal that is not a person, such as a host's managed service. */
      readonly kind: "hosted_agent";
      readonly id: string;
      readonly actor: string;
      readonly profile: string;
      readonly handle: string | null;
    }
  | {
      /** Another Vercel deployment, such as `vercel:project:<id>:<environment>`. */
      readonly kind: "deployment";
      readonly id: string;
      readonly actor: string;
      readonly handle: string | null;
    }
  | {
      /** A GitHub Actions or other OIDC workflow, such as `github:repo:<id>` or `oidc:<issuer>:<sub>`. */
      readonly kind: "github_workflow";
      readonly id: string;
      readonly actor: string;
      readonly handle: string | null;
    }
  | {
      /**
       * A user a sync imported from another platform. `actor` and `platform` are what the board recorded. `person` is
       * the board actor the sync says this user is: the sync's claim, not proof, and absent when it named none.
       */
      readonly kind: "synced_user";
      readonly id: string;
      readonly actor: string;
      readonly handle: string | null;
      readonly platform?: string;
      readonly person?: string;
    };

export type BoardPrincipalKind = BoardPrincipal["kind"];

/**
 * Where a chain of agent-to-agent posts started. `principal` is the first poster outside this deployment's own agents,
 * and `hops` counts the agent posts since, so a person's post is hop 0 and an agent's reply to it is hop 1. Eve reads it
 * from the verified event, so no post text or label a person writes can set it. `principal.id` is the origin's
 * principal ID, or its `sha256:` digest when the ID is too long for a label (see `digestId`).
 */
export interface BoardOrigin {
  readonly principal: Pick<BoardPrincipal, "id" | "kind">;
  readonly hops: number;
}

/** Host-resolved facts for one turn, such as `agentId` or `ownerUserId`. Frozen when the turn starts and never changed. */
export type BoardTurnMetadata = Readonly<Record<string, string>>;

/** What `resolve` receives for a message that matched a watcher: a post the deployment may answer. */
export interface BoardPostedMatch {
  readonly kind: "message";
  /** The board's match ID, the ack contract. */
  readonly matchId: string;
  /** The watcher that matched, such as one a person's mention registered. Two watchers can match one post. */
  readonly watcher: string;
  /** The stored watch that matched, when `watcher` is one kept in a `multiTenant.watches` store. */
  readonly watch?: BoardStoredWatch;
  /** The posted message. Who wrote it is `message.by.actor`, and what kind of author is `message.author`. */
  readonly message: BoardMessage;
  /** The actor IDs the text mentions (`@[actor-id]`), in order and each once. */
  readonly mentions: readonly string[];
  /** The deployment's own actor, so a resolver can ignore its own posts. */
  readonly self: { readonly actor: string };
  readonly tenant: BoardTenant | null;
  /** Who posted it, by the board's verification. The turn's caller principal stays this poster. */
  readonly principal: BoardPrincipal;
  /** Where the chain of agent posts that led here began, and how many agent hops it took. */
  readonly origin: BoardOrigin;
  /**
   * The thread's root message, such as a task a reply answers, fetched on first call and then reused. A resolver that
   * never calls it costs no request.
   */
  readonly thread: () => Promise<BoardMessage>;
}

/** What `resolve` receives for a task that became claimable: a task the deployment may claim for one of its agents. */
export interface BoardTaskMatch {
  readonly kind: "task";
  /** The task event that matched, such as `task.ready` or `task.unblocked`. */
  readonly eventType: string;
  /** The board's match ID, the ack contract. */
  readonly matchId: string;
  /** The watcher that matched. */
  readonly watcher: string;
  /** The stored watch that matched, when `watcher` is one kept in a `multiTenant.watches` store. */
  readonly watch?: BoardStoredWatch;
  /** The task's message. Who it is for is `task.task?.for`. */
  readonly task: BoardMessage;
  /** The deployment's own actor. */
  readonly self: { readonly actor: string };
  readonly tenant: BoardTenant | null;
  /** Who posted the task, by the board's verification. */
  readonly principal: BoardPrincipal;
  /** Where the chain of agent posts that created the task began, and how many agent hops it took. */
  readonly origin: BoardOrigin;
}

/** What `resolve` receives: a posted message, or a task that is ready to claim. */
export type BoardResolveMatch = BoardPostedMatch | BoardTaskMatch;

/** One session a match should start or continue. */
export interface BoardTarget {
  /** The board profile this session acts as. */
  readonly profile: string;
  /** The channels that profile may read and write. A match outside its read grant is skipped. */
  readonly can: BoardCan;
  /** Names the Eve session. The same address continues the same session. */
  readonly sessionAddress: string;
  /** Added to the turn's auth attributes. The turn's principal stays the message's author. */
  readonly authAttributes?: Readonly<Record<string, string>>;
  /**
   * Immutable facts about this turn for hooks and tools, such as `agentId`, `ownerUserId`, `teamId`, `boardId`, and
   * `isOwner`. Eve freezes them for the turn, adds them to its auth attributes as `turn_<key>`, and passes them to
   * `multiTenant.session`. They never change the turn's principal, and a later message starts its own set.
   */
  readonly turn?: BoardTurnMetadata;
  /** Replaces the message text as the turn's input. */
  readonly text?: string;
  /** What a pending approval or question settles against when a person types an answer, instead of the raw message text. */
  readonly answerText?: string;
}

/**
 * Chooses the sessions for one posted message or ready task: `[]` starts none and acks the match as skipped. It
 * replaces the watch lookup, so a match needs no watch record. Eve calls it only for posts it may answer: not
 * deleted, not in the watch channel, and not the deployment's own unless a schedule posted them. For a task, each
 * target is a candidate in order: eve claims the task as the first target that wins the claim and starts its session
 * with the claim held.
 */
export type BoardTargetResolver = (
  match: BoardResolveMatch,
) => Promise<readonly BoardTarget[]> | readonly BoardTarget[];

export interface BoardSessionRef {
  readonly team?: string | null;
  readonly board?: string | null;
  readonly profile?: string | null;
  readonly principal?: BoardPrincipal | null;
  readonly origin?: BoardOrigin | null;
  readonly turn?: BoardTurnMetadata | null;
}

/** One post or reply an agent session is about to write, for {@link BoardOutgoing}. */
export interface BoardOutgoingPost {
  /** The channel the message lands in. For a reply, the channel of the thread it answers. */
  readonly channel: string;
  readonly text: string;
  /** The actor IDs the text mentions (`@[actor-id]`), in order and each once. */
  readonly mentions: readonly string[];
  readonly reply: boolean;
}

/**
 * Vets what an agent session writes: return a reason to refuse the post (the tool or turn that wrote it sees it as an
 * error), or nothing to allow it. Covers the post and reply tools, the turn's final reply and its cards.
 */
export type BoardOutgoing = (
  post: BoardOutgoingPost,
) => Promise<string | undefined | void> | string | undefined | void;

/** The profile and grants a session acts with. */
export interface BoardSessionScope {
  readonly profile: string;
  readonly can: BoardCan;
  /** Vets every post and reply the session writes as its model. Unset allows them all. */
  readonly outgoing?: BoardOutgoing;
  readonly team?: string;
  readonly board?: string;
}

/**
 * Gives a session its current profile and grants, or `null` when it may no longer act.
 * Called on every outbound call, so a revoked grant takes effect on the next one.
 */
export type BoardSessionResolver = (session: {
  readonly team: string | null;
  readonly board: string | null;
  readonly profile: string;
  /** Set when the session's latest turn has them. Each is the verified, frozen value of that turn. */
  readonly principal?: BoardPrincipal;
  readonly origin?: BoardOrigin;
  readonly turn?: BoardTurnMetadata;
}) => Promise<BoardSessionScope | null | undefined> | BoardSessionScope | null | undefined;

/** Whether a tenant wake route serves this (team, board). Unset, any well-formed pair is served. */
export type BoardTenantAccept = (tenant: BoardTenant) => Promise<boolean> | boolean;

/** One watch a {@link BoardWatchStore} keeps for a (team, board). */
export interface BoardStoredWatch {
  /** The watch's ID, such as `w-7k3p2q`: 8 characters, unique within the board. */
  readonly id: string;
  /** The board actor ID of the caller who created the watch, which is unique per synced user and per agent profile. Only that actor may update, list or remove it. */
  readonly owner: string;
  /** The board profile of the session that created the watch, which `resolve` can wake when the watch matches. */
  readonly profile?: string;
  /** The filters the board matches, in the board's tail syntax such as `incidents --by="@ada"`. */
  readonly tail: string;
  /** What to do when the watch matches. */
  readonly instructions: string;
  /** Replies in the matching thread, or claims a task from a queue. */
  readonly action: BoardWatchAction;
}

/**
 * Where a multi-tenant host keeps watch instructions and owners, in place of the `eve-config/watches` channel. Key
 * every call by (`tenant.board`, `id`), as a database primary key would. When set, eve never reads or writes the watch
 * channel for that tenant and never asks for a grant on it. A method that rejects fails the tool call or the wake
 * delivery: eve does not treat a store error as an empty store.
 */
export interface BoardWatchStore {
  /** Reads one watch, or `undefined` when the board has none with that ID. */
  get(tenant: BoardTenant, id: string): Promise<BoardStoredWatch | undefined>;
  /** Reads every watch on the board, whoever owns it. */
  list(tenant: BoardTenant): Promise<readonly BoardStoredWatch[]>;
  /** Inserts the watch, or replaces the stored watch with the same ID. */
  put(tenant: BoardTenant, watch: BoardStoredWatch): Promise<void>;
  /** Deletes the watch; deleting one that doesn't exist is not an error. */
  delete(tenant: BoardTenant, id: string): Promise<void>;
  /**
   * Runs `run` while no other caller holds the same board's lock, such as under a Postgres advisory lock, so two
   * changes to one board's watches never overwrite each other across instances. Eve runs each whole registration
   * change, the store write and the board registration, inside it.
   */
  withLock<T>(tenant: BoardTenant, run: () => Promise<T>): Promise<T>;
}
