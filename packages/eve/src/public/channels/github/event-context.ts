import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { Answer, StrictAnswers } from "#shared/input.js";
import type {
  ChannelFrom,
  ChannelResolveSession,
  ChannelSource,
} from "#channel/channel-operations.js";
import { toSessionSendOptions, type SessionSendOptions } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";

import { createLogger, logError } from "#internal/logging.js";
import { getGitHubRepository } from "#public/channels/github/api.js";
import {
  buildGitHubBinding,
  buildGitHubInstallationHandle,
  type GitHubInstallationHandle,
} from "#public/channels/github/binding.js";
import type {
  GitHubChannelConfig,
  GitHubReceiveTarget,
} from "#public/channels/github/githubChannel.js";
import {
  githubDeliveryIdempotencyKey,
  type GitHubDelivery,
  type GitHubRepositoryRef,
  type GitHubUser,
  type GitHubWebhookEnvelope,
  type GitHubWebhookEvent,
} from "#public/channels/github/inbound.js";
import {
  continuationTokenFromState,
  stateFromReceiveTarget,
  type GitHubChannelState,
} from "#public/channels/github/state.js";
import { readNonEmptyString } from "#shared/guards.js";

const log = createLogger("github.channel");

/** A GitHub issue or pull request conversation addressed from `onEvent`. */
export type GitHubSessionTarget = Omit<GitHubReceiveTarget, "initialMessage">;

/** Options for one turn requested by a generic GitHub event handler. */
export type GitHubEventSendOptions = SessionSendOptions & {
  readonly target: GitHubReceiveTarget;
};

/** Options for answering pending input requests from a generic GitHub event handler. */
export interface GitHubEventRespondOptions {
  readonly auth: SessionAuthContext | null;
  readonly target: GitHubSessionTarget;
}

/**
 * Imperative surface handed to `githubChannel({ onEvent })`. A generic webhook
 * is not tied to one conversation, so the context exposes an installation
 * scoped API handle plus session operations that each take an explicit
 * `target`, rather than the conversation-scoped {@link GitHubInboundContext}.
 */
export interface GitHubInboundEventContext {
  /** The webhook delivery that triggered the handler. */
  readonly delivery: GitHubDelivery;
  /** GitHub REST access for the installation that sent the webhook. */
  readonly github: GitHubInstallationHandle;
  /**
   * Session idempotency key for this delivery, or `undefined` when the webhook
   * carried no `x-github-delivery` header and its id was inferred. Pass it as
   * `idempotencyKey` to `send` so a redelivered webhook queues one turn.
   */
  readonly idempotencyKey: string | undefined;
  /** The installation that sent the webhook, when the payload names one. */
  readonly installationId: number | undefined;
  /** The repository the webhook concerns, or `null` for organization level webhooks. */
  readonly repository: GitHubRepositoryRef | null;
  /** The user who triggered the webhook, or `null` when the payload names none. */
  readonly sender: GitHubUser | null;
  /**
   * Starts a turn on the issue or pull request in `options.target`, like
   * `receive`. Pass `idempotencyKey: ctx.idempotencyKey` so a redelivered
   * webhook queues one turn.
   */
  send(message: MessageContent, options: GitHubEventSendOptions): Promise<Delivery>;
  /** Answers pending input requests on one issue or pull request. */
  respond<const TResponses extends readonly Answer[]>(
    answers: StrictAnswers<TResponses>,
    options: GitHubEventRespondOptions,
  ): ReturnType<ChannelSource<GitHubChannelState>["respond"]>;
  /** Cancels the active turn on one issue or pull request. */
  cancel(input: {
    readonly target: GitHubSessionTarget;
    readonly turnId?: string;
  }): ReturnType<ChannelSource<GitHubChannelState>["cancel"]>;
  /** Compacts the current session of one issue or pull request. */
  compact(input: {
    readonly target: GitHubSessionTarget;
  }): ReturnType<ChannelSource<GitHubChannelState>["compact"]>;
  /** Clears the current session of one issue or pull request. */
  clear(input: {
    readonly target: GitHubSessionTarget;
  }): ReturnType<ChannelSource<GitHubChannelState>["clear"]>;
  /** Retires the current session of one issue or pull request without creating a replacement. */
  end(input: {
    readonly reason?: string;
    readonly target: GitHubSessionTarget;
  }): ReturnType<ChannelSource<GitHubChannelState>["end"]>;
  /** Resolves the current session of one issue or pull request. */
  resolveSession(input: {
    readonly target: GitHubSessionTarget;
  }): ReturnType<ChannelResolveSession>;
  /** Keeps detached handler work alive after the webhook is acknowledged. */
  readonly waitUntil: (task: Promise<unknown>) => void;
}

async function resolveGitHubTarget(input: {
  readonly config: GitHubChannelConfig;
  readonly operation: string;
  readonly target: Partial<GitHubReceiveTarget>;
}): Promise<{ readonly state: GitHubChannelState; readonly token: string }> {
  const { target } = input;
  const owner = readNonEmptyString(target.owner);
  const repo = readNonEmptyString(target.repo);
  if (owner === undefined || repo === undefined) {
    throw new Error(`${input.operation} requires target.owner and target.repo.`);
  }

  const destinationCount = [
    target.issueNumber !== undefined,
    target.pullRequestNumber !== undefined,
  ].filter(Boolean).length;
  if (destinationCount !== 1) {
    throw new Error(`${input.operation} requires exactly one of issueNumber or pullRequestNumber.`);
  }

  const repositoryId =
    target.repositoryId ??
    (
      await getGitHubRepository({
        api: input.config.api,
        credentials: input.config.credentials,
        installationId: target.installationId,
        owner,
        repo,
      })
    ).id;

  const state = stateFromReceiveTarget({ owner, repo, repositoryId, target });
  return { state, token: continuationTokenFromState(state) };
}

export async function sendToGitHubTarget(input: {
  readonly config: GitHubChannelConfig;
  readonly from: ChannelFrom<GitHubChannelState>;
  readonly message: MessageContent;
  readonly operation: string;
  readonly options: SessionSendOptions;
  readonly target: GitHubReceiveTarget;
}): Promise<Delivery> {
  const options = toSessionSendOptions(input.options);
  const { state, token } = await resolveGitHubTarget(input);
  if (input.target.initialMessage !== undefined) {
    const { thread } = buildGitHubBinding({ config: input.config, state });
    await thread.post(input.target.initialMessage);
  }
  return input.from(token).send(input.message, { ...options, state });
}

export async function dispatchGitHubEvent(input: {
  readonly config: GitHubChannelConfig;
  readonly envelope: GitHubWebhookEnvelope;
  readonly from: ChannelFrom<GitHubChannelState>;
  readonly handler: NonNullable<GitHubChannelConfig["onEvent"]>;
  readonly resolveSession: ChannelResolveSession;
}): Promise<void> {
  const { config, envelope, from } = input;
  const waitUntilTasks: Promise<unknown>[] = [];
  const tokenFor = async (target: GitHubSessionTarget) =>
    (await resolveGitHubTarget({ config, operation: "githubChannel() onEvent", target })).token;
  const sourceFor = async (target: GitHubSessionTarget) => from(await tokenFor(target));
  const ctx: GitHubInboundEventContext = {
    cancel: async ({ target, turnId }) => (await sourceFor(target)).cancel({ turnId }),
    clear: async ({ target }) => (await sourceFor(target)).clear(),
    compact: async ({ target }) => (await sourceFor(target)).compact(),
    delivery: envelope.delivery,
    end: async ({ reason, target }) => (await sourceFor(target)).end({ reason }),
    github: buildGitHubInstallationHandle({ config, installationId: envelope.installationId }),
    idempotencyKey: await githubDeliveryIdempotencyKey(envelope.delivery.id),
    installationId: envelope.installationId,
    repository: envelope.repository,
    resolveSession: async ({ target }) => input.resolveSession(await tokenFor(target)),
    respond: async (answers, { auth, target }) =>
      (await sourceFor(target)).respond(answers, { auth }),
    send: async (message, { target, ...send }) =>
      sendToGitHubTarget({
        config,
        from,
        message,
        operation: "githubChannel() onEvent",
        options: send,
        target,
      }),
    sender: envelope.sender,
    waitUntil(task) {
      waitUntilTasks.push(task);
    },
  };
  const event: GitHubWebhookEvent = {
    action: typeof envelope.raw.action === "string" ? envelope.raw.action : null,
    name: envelope.delivery.event,
    payload: envelope.raw,
  };

  try {
    await input.handler(ctx, event);
  } catch (error) {
    logError(log, "GitHub event handler failed", error, {
      deliveryId: envelope.delivery.id,
      event: event.name,
    });
  }

  await Promise.allSettled(waitUntilTasks);
}
