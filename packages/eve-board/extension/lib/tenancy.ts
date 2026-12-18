import type { BoardActor, BoardAuthor, BoardCan, BoardMessage } from "./client.ts";

/**
 * The (team, board) pair a wake belongs to. A board the tenant wake route names carries the route's team and board ID;
 * a configured or pinned board is the deployment's own tenant: its configured board ID or key, and its team, which is
 * `null` when none is configured.
 */
export interface BoardTenant {
  /** The team slug or ID, such as `team_x`, or `null` for the deployment's own team. */
  readonly team: string | null;
  /** The board ID such as `brd_123`, or the configured board key. */
  readonly board: string;
}

/** What `resolve` receives for a message that matched a watcher: a post the deployment may answer. */
export interface BoardPostedMatch {
  readonly kind: "message";
  /** The board's match ID, the ack contract. */
  readonly matchId: string;
  /** The watcher that matched, such as one a person's mention registered. Two watchers can match one post. */
  readonly watcher: string;
  /** The posted message. Who wrote it is `message.by.actor`, and what kind of author is `message.author`. */
  readonly message: BoardMessage;
  /** The actor IDs the text mentions (`@[actor-id]`), in order and each once. */
  readonly mentions: readonly string[];
  /** The deployment's own actor, so a resolver can ignore its own posts. */
  readonly self: { readonly actor: string };
  readonly tenant: BoardTenant;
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
  /** The task's message. Who it is for is `task.task?.for`. */
  readonly task: BoardMessage;
  /** The deployment's own actor. */
  readonly self: { readonly actor: string };
  readonly tenant: BoardTenant;
}

/** What `resolveReaction` receives for a `reaction.added` event that matched a watcher. */
export interface BoardReactionMatch {
  readonly kind: "reaction";
  /** The board's match ID, the ack contract. */
  readonly matchId: string;
  /** The watcher that matched. */
  readonly watcher: string;
  /** The emoji short name that was added, such as `eyes` or `thumbs_up`. */
  readonly emoji: string;
  /** The board actor who added the reaction. */
  readonly by: BoardAuthor;
  /** Display metadata for the reactor, when known. */
  readonly actor: BoardActor | null;
  /** The message that was reacted to. */
  readonly message: BoardMessage;
  /** The deployment's own actor, so a resolver can ignore its own reactions. */
  readonly self: { readonly actor: string };
  readonly tenant: BoardTenant;
  /**
   * The thread's root message, fetched on first call and then reused. A resolver that never calls
   * it costs no request.
   */
  readonly thread: () => Promise<BoardMessage>;
}

/**
 * Chooses the sessions to wake for a `reaction.added` event: `[]` skips it. Eve drops any target
 * whose own profile added the reaction so a session never wakes on its own reactions.
 */
export type BoardReactionResolver = (
  match: BoardReactionMatch,
) => Promise<readonly BoardTarget[]> | readonly BoardTarget[];

/** What `resolve` receives: a posted message, or a task that is ready to claim. */
export type BoardResolveMatch = BoardPostedMatch | BoardTaskMatch;

/** One session a match should start or continue. */
export interface BoardTarget {
  /** The board profile this session acts as. */
  readonly profile: string;
  /** The channels that profile may read and write. A match outside its read grant is skipped. */
  readonly can: BoardCan;
  /**
   * Names the Eve session within the tenant the resolver is called for. The same address continues the same session;
   * eve scopes it to the tenant's team and board, so two tenants can use the same address without sharing a session.
   */
  readonly sessionAddress: string;
  /** Added to the turn's auth attributes. The turn's principal stays the message's author, and the attributes the channel sets from the message (such as `actor_kind`) are kept. */
  readonly authAttributes?: Readonly<Record<string, string>>;
  /** Replaces the message text as the turn's input. */
  readonly text?: string;
  /** What a pending approval or question settles against when a person types an answer, instead of the raw message text. */
  readonly answerText?: string;
  /** For a ready task: whether a turn that ends still holding its claim releases it. Defaults to true. */
  readonly releaseOnIdle?: boolean;
}

/**
 * Chooses the sessions for one posted message or ready task: `[]` starts none and acks the match as skipped. It
 * replaces the watch lookup on every board the deployment serves, so a match needs no watch record. Eve calls it for
 * every post that isn't deleted and isn't in the watch channel, the deployment's own posts included (compare
 * `match.self`), so a resolver with side effects sees them too. Afterward eve drops a target that is the deployment's
 * own profile answering its own post, unless a schedule posted it. For a task, each
 * target is a candidate in order: eve claims the task as the first target that wins the claim and starts its session
 * with the claim held.
 */
export type BoardTargetResolver = (
  match: BoardResolveMatch,
) => Promise<readonly BoardTarget[]> | readonly BoardTarget[];

/** The ids a session persists. The resolver turns them back into grants. */
export interface BoardSessionRef {
  readonly team?: string | null;
  readonly board?: string | null;
  readonly profile?: string | null;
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
export type BoardSessionResolver = (
  session: Required<BoardSessionRef> & { readonly profile: string },
) => Promise<BoardSessionScope | null | undefined> | BoardSessionScope | null | undefined;

/** Whether the tenant wake route serves this (team, board). The route takes no credentials, so only a pair this accepts is served. */
export type BoardTenantAccept = (tenant: BoardTenant) => Promise<boolean> | boolean;

export class BoardSessionLookupError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "BoardSessionLookupError";
  }
}
