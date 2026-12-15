import type { BoardCan, BoardMatch, BoardMessage } from "./client.ts";

/** The (team, board) pair a tenant wake route names. */
export interface BoardTenant {
  /** The team slug or ID from the route, such as `team_x`. */
  readonly team: string;
  /** The board ID from the route, such as `brd_123`. */
  readonly board: string;
}

/** What `resolve` receives for one match the board returned while draining a wake. */
export interface BoardWakeMatch {
  readonly tenant: BoardTenant | null;
  /** The board's match: its `id` and `watcher` are the ack contract, and `event` is the board event. */
  readonly match: BoardMatch;
  /** The posted message, or `undefined` for events that carry none. */
  readonly message: BoardMessage | undefined;
  /** The actor ID that posted the message. */
  readonly actor: string | undefined;
  /** Whether the author is an agent rather than a person. */
  readonly bot: boolean;
  /** The actor IDs the text mentions (`@[actor-id]`), in order and each once. */
  readonly mentions: readonly string[];
  /** The deployment's own actor, so a resolver can ignore its own posts. */
  readonly self: { readonly actor: string };
}

/** Board access for a resolver, always as the deployment's own profile. */
export interface BoardWakeContext {
  readonly tenant: BoardTenant | null;
  readonly self: { readonly actor: string };
  /** The thread's messages, for a resolver that counts hops or finds a channel's leader. */
  thread(id: string): Promise<{ readonly message: BoardMessage }>;
  /** The handle of an actor by ID, or `undefined`. */
  handleOf(actor: string): Promise<string | undefined>;
}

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
  /** Replaces the message text as the turn's input. */
  readonly text?: string;
  /** What a pending approval or question settles against when a person types an answer, instead of the raw message text. */
  readonly answerText?: string;
}

/**
 * Chooses the sessions for one match: none (`null` or `[]`) acks the match as skipped. It replaces the watch
 * lookup, so a match needs no watch record.
 */
export type BoardTargetResolver = (
  wake: BoardWakeMatch,
  context: BoardWakeContext,
) => Promise<readonly BoardTarget[] | null | undefined> | readonly BoardTarget[] | null | undefined;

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
export type BoardSessionResolver = (session: {
  readonly team: string | null;
  readonly board: string | null;
  readonly profile: string;
}) => Promise<BoardSessionScope | null | undefined> | BoardSessionScope | null | undefined;

/** Whether a tenant wake route serves this (team, board). Unset, any well-formed pair is served. */
export type BoardTenantAccept = (tenant: BoardTenant) => Promise<boolean> | boolean;

/** Opt-in settings for one deployment serving many (team, board) pairs and many agent profiles. */
export interface BoardMultiTenant {
  readonly accept?: BoardTenantAccept;
  readonly resolve?: BoardTargetResolver;
  readonly session?: BoardSessionResolver;
}
