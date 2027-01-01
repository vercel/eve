import type { NetworkPolicySandboxSession } from "#shared/sandbox-session.js";
import { postedIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import { renderTextInteraction } from "#shared/resolve-text.js";
import type { SessionAuthContext } from "#channel/types.js";

import { createLogger, logError } from "#context/logging.js";
import type { GitHubApiOptions } from "#channels/github/api.js";
import type { GitHubBotNameResolver, GitHubChannelCredentials } from "#channels/github/auth.js";
import {
  checkoutGitHubRepository,
  GitHubCredentialRevocationError,
} from "#channels/github/checkout.js";
import { shouldDispatchGitHubComment, type GitHubComment } from "#channels/github/inbound.js";
import type {
  GitHubChannelEvents,
  GitHubEventContext,
  GitHubInboundContext,
  GitHubInboundResult,
  GitHubProgressConfig,
} from "#channels/github/githubChannel.js";
import { splitGitHubCommentBody } from "#channels/github/limits.js";
import type { SessionContext } from "#definitions/authoring/callback-context.js";
import type { RuntimeSandboxSession } from "#shared/sandbox-session.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { startsReplyTurn } from "#channel/reply-turn.js";

const log = createLogger("github.defaults");

/**
 * Projects a GitHub webhook actor into an eve {@link SessionAuthContext}. Sets `principalId` to
 * `github:<sender.id>`, `principalType` to `"service"` for bot senders and `"user"` otherwise, and
 * copies conversation and repository metadata into `attributes`. Reuse it when composing a custom
 * `onComment` hook.
 */
export function defaultGitHubAuth(ctx: GitHubInboundContext): SessionAuthContext {
  const { sender } = ctx;
  return {
    attributes: {
      conversation_kind: ctx.conversation.kind,
      delivery_id: ctx.delivery.id,
      installation_id: String(ctx.github.installationId ?? ""),
      issue_number: String(ctx.conversation.issueNumber ?? ""),
      pull_request_number: String(ctx.conversation.pullRequestNumber ?? ""),
      repository: ctx.repository.fullName,
      repository_id: String(ctx.repository.id),
      user_login: sender.login,
      user_type: sender.type,
    },
    authenticator: "github-webhook",
    issuer: `github:${ctx.repository.owner}`,
    principalId: `github:${sender.id}`,
    principalType: sender.type === "Bot" ? "service" : "user",
    subject: sender.login,
  };
}

interface GitHubDefaultDispatchOptions {
  readonly botName?: GitHubBotNameResolver;
}

export async function defaultOnComment(
  ctx: GitHubInboundContext,
  comment: GitHubComment,
  options: GitHubDefaultDispatchOptions,
): Promise<GitHubInboundResult> {
  if (
    !shouldDispatchGitHubComment({
      author: comment.author,
      body: comment.body,
      botName: await options.botName?.(),
    })
  ) {
    return null;
  }
  return { auth: defaultGitHubAuth(ctx) };
}

interface GitHubDefaultEventOptions {
  readonly api?: GitHubApiOptions;
  readonly botName?: GitHubBotNameResolver;
  readonly credentials?: GitHubChannelCredentials;
  readonly progress?: GitHubProgressConfig;
}

export function createDefaultEvents(options: GitHubDefaultEventOptions = {}): GitHubChannelEvents {
  async function showPrompt(channel: GitHubEventContext, request: Interaction): Promise<void> {
    const sections = [renderInteraction(request)];
    const replyInstruction = renderReplyInstruction(request, await options.botName?.());
    if (replyInstruction !== undefined) sections.push(replyInstruction);
    await postCommentChunks(channel, sections.join("\n\n"));
  }

  return {
    ...surfaceEvents<GitHubEventContext>({
      post: postCommentChunks,
      restart: "comment",
      requests: { showOne: showPrompt },
      signIns: gitHubSignIns,
    }),

    async "turn.started"(event, ctx) {
      const { channel } = ctx;
      if (startsReplyTurn(event, ctx.view)) return;
      if (options.progress?.reactions !== false) {
        try {
          await channel.thread.react("eyes");
        } catch (error) {
          logError(log, "GitHub reaction failed — swallowed", error);
        }
      }

      await checkoutRepositoryForTurn(channel, ctx, options);
    },
  };
}

function renderInteraction(request: Interaction): string {
  const body = renderTextInteraction(request.request);
  return request.request.allowFreeform === true
    ? `${body}\n\nYou can also reply with a custom answer.`
    : body;
}

function renderReplyInstruction(
  request: Interaction,
  botName: string | undefined,
): string | undefined {
  const name = botName?.trim();
  if (!name) return undefined;
  const example = request.request.options?.[0]?.label ?? "<your answer>";
  return `Answer by mentioning me in a reply, e.g. \`@${name} ${example}\`.`;
}

async function checkoutRepositoryForTurn(
  channel: Parameters<NonNullable<GitHubChannelEvents["turn.started"]>>[1]["channel"],
  ctx: SessionContext,
  options: GitHubDefaultEventOptions,
): Promise<void> {
  const { state } = channel;
  let sandbox: RuntimeSandboxSession | undefined;
  try {
    sandbox = await ctx.getSandbox();
    if (!("setNetworkPolicy" in sandbox)) {
      throw new Error("GitHub checkout requires a sandbox provider with mutable network policy.");
    }
    const checkout = await checkoutGitHubRepository(
      sandbox as RuntimeSandboxSession & NetworkPolicySandboxSession,
      {
        api: options.api,
        baseRef: state.baseRef,
        baseSha: state.baseSha,
        credentials: options.credentials,
        defaultBranch: state.defaultBranch,
        headRef: state.headRef,
        headSha: state.headSha,
        includeBase: state.pullRequestNumber !== null,
        installationId: state.installationId,
        owner: state.owner,
        pullRequestNumber: state.pullRequestNumber,
        repo: state.repo,
      },
    );
    state.checkoutPath = checkout.path;
    state.headSha = checkout.sha;
    state.baseRef = checkout.baseRef;
  } catch (error) {
    if (error instanceof GitHubCredentialRevocationError) {
      logError(log, "GitHub credential revocation failed — stopping sandbox", error);
      if (sandbox !== undefined && typeof sandbox.stop === "function") {
        await sandbox.stop().catch((stopError: unknown) => {
          logError(
            log,
            "Failed to stop sandbox after GitHub credential revocation failure",
            stopError,
          );
        });
      }
      throw error;
    }
    logError(log, "GitHub checkout failed — swallowed", error);
  }
}

function gitHubSignIns(channel: GitHubEventContext): SignInSurface {
  const post = async (text: string) => {
    await postCommentChunks(channel, text);
    return undefined;
  };
  return {
    private: false,
    postChallenge: async () => undefined,
    post,
    postStatus: (signIn) =>
      post(
        `Authorization required for ${signIn.displayName}. The person who asked must sign in before I can continue.`,
      ),
    posted: postedIn(channel.state, "pendingSignIns"),
  };
}

async function postCommentChunks(
  channel: Parameters<NonNullable<GitHubChannelEvents["turn.started"]>>[1]["channel"],
  body: string,
): Promise<void> {
  for (const chunk of splitGitHubCommentBody(body)) {
    await channel.thread.post(chunk);
  }
}
