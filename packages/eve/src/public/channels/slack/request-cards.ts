import {
  interaction as interactionOf,
  type Interaction,
  type RefusedAnswer,
  type RequestBatch,
} from "#channel/interaction-prompts.js";
import { escapeSlackText } from "#compiled/@chat-adapter/slack/format.js";
import { createLogger, logError } from "#internal/logging.js";
import { responderOf } from "#protocol/session-projection/reader.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { slackSessionTargetOf } from "#public/channels/slack/api.js";
import {
  slackUserIdForPrincipal,
  slackUserIdFromAuthContext,
} from "#public/channels/slack/auth.js";
import type { BlockKitBlock } from "#public/channels/slack/blocks.js";
import {
  answeredBlocksFromActionBlock,
  isFreeformAction,
  isHitlAction,
  renderInteractionPostParts,
  type SlackHitlRoute,
} from "#public/channels/slack/hitl.js";
import {
  SLACK_MAX_BLOCKS_PER_MESSAGE,
  SLACK_SECTION_TEXT_MAX_LENGTH,
  truncateMessageText,
} from "#public/channels/slack/limits.js";
import type {
  SlackCardMessage,
  SlackInteractionCard,
  SlackInteractionCardChain,
  SlackInteractionCardParts,
} from "#public/channels/slack/renderers.js";
import {
  isRefusedPayloadCode,
  refusedPayloadError,
} from "#public/channels/slack/reply-delivery.js";
import type {
  SlackApprovalChannel,
  SlackApprovalChannelResolver,
  SlackChannelState,
  SlackEventContext,
  SlackInteractionCardRecord,
  SlackInteractionCardRequest,
} from "#public/channels/slack/slackChannel.js";
import { truncate } from "#public/channels/text.js";
import type { ChannelEventContext } from "#public/definitions/channel.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";

const log = createLogger("slack.request-cards");
type RequestCardContext = ChannelEventContext<SlackEventContext>;
type PrivateDestination = Exclude<SlackApprovalChannel, "thread">;

interface RenderedCard {
  readonly fallback: SlackInteractionCardParts;
  readonly parts: SlackInteractionCardParts;
}

export function defaultInteractionCard(
  card: SlackInteractionCard,
  route?: SlackHitlRoute,
): SlackInteractionCardParts {
  const { interaction } = card;
  const open = renderInteractionPostParts(interaction, route);
  if (interaction.status === "open" && interaction.answer === undefined) return open;
  const { label, text } = endingOf(interaction);
  const by = card.answeredBy === undefined ? "" : ` by <@${card.answeredBy}>`;
  const line = `:white_check_mark: *${truncate(escapeSlackText(label), 500)}*${by}`;
  const answered = answeredBlocksFromActionBlock({
    answerLabel: label,
    block: open.controls.blocks[0],
    userId: card.answeredBy,
  })?.[0] ?? {
    text: {
      text: `${truncate(escapeSlackText(interaction.request.prompt), SLACK_SECTION_TEXT_MAX_LENGTH - line.length - 1)}\n${line}`,
      type: "mrkdwn",
    },
    type: "section",
  };
  return { controls: { blocks: [answered as BlockKitBlock], text } };
}

export async function postRequestCards(
  batch: RequestBatch,
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
  approvalChannel: SlackApprovalChannelResolver | undefined,
): Promise<void> {
  forgetSettledCards(ctx);
  const privateReqs: { destination: PrivateDestination; request: Interaction }[] = [];
  const threadReqs: Interaction[] = [];
  for (const request of batch.requests) {
    const dest = approvalChannel ? await approvalChannel(request, ctx) : "thread";
    if (dest === "direct-message" || dest === "ephemeral")
      privateReqs.push({ destination: dest, request });
    else threadReqs.push(request);
  }
  await postThreadCards(threadReqs, ctx, chain);
  for (const { destination, request } of privateReqs) {
    await postPrivateCard(request, destination, ctx, chain);
  }
}

export async function showAnswerChange(
  interactionId: string,
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
): Promise<void> {
  forgetSettledCards(ctx);
  const record = recordOf(ctx.channel.state, interactionId);
  if (!record || sessionTables(ctx.view).interactions[interactionId]?.status !== "open") return;
  let next = record;
  if (record.destination === "ephemeral") {
    const interaction = interactionOf(sessionTables(ctx.view), interactionId);
    const reviewer = reviewerOf(ctx);
    if (interaction && reviewer) {
      const card = cardOf(interaction, "ephemeral", ctx);
      if (card.interaction.answer === undefined) {
        const delivery = await deliverEphemeral(
          ctx,
          record.channelId,
          reviewer,
          renderRequestCard(chain, card, record.route),
        );
        next = {
          ...record,
          requests: [{ blocks: delivery.blocks, interactionId }],
          ts: delivery.ts,
        };
      }
    }
  } else {
    next = await writeRequests(ctx, chain, record, [interactionId]);
  }
  replace(ctx.channel.state, record, next);
}

export async function settleRequestCard(
  interactionId: string,
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
): Promise<void> {
  const { channel } = ctx;
  forgetSettledCards(ctx);
  const record = recordOf(channel.state, interactionId);
  const tables = sessionTables(ctx.view);
  const settling = (record?.requests ?? []).filter(
    (r) => r.settled !== true && tables.interactions[r.interactionId]?.status === "settled",
  );
  if (!record || settling.length === 0) return;

  const ids = settling.map((r) => r.interactionId);
  const written = await writeRequests(ctx, chain, record, ids);
  const current: SlackInteractionCardRecord = {
    ...written,
    requests: written.requests.map((r) =>
      ids.includes(r.interactionId) ? { ...r, settled: true } : r,
    ),
  };
  replace(channel.state, record, current);

  if (current.announcementTs && channel.state.channelId) {
    for (const id of ids) {
      const interaction = interactionOf(tables, id);
      if (!interaction) continue;
      const card = cardOf(interaction, current.destination, ctx);
      const by = card.answeredBy ? ` by <@${card.answeredBy}>` : "";
      await callSlack(channel, "chat.update", id, {
        channel: channel.state.channelId,
        text: `${threadNoteEndingOf(card.interaction)}${by}.`,
        ts: current.announcementTs,
      });
    }
  }
  for (const r of settling) {
    if (r.detailsTs) await retireDetails(channel, current, r.detailsTs);
  }
  if (current.requests.every((r) => r.settled === true)) replace(channel.state, current, undefined);
}

export async function notifyRefusedResponder(
  refused: RefusedAnswer,
  channel: SlackEventContext,
): Promise<void> {
  const userId = slackUserIdForPrincipal(channel.state, refused.responder?.id);
  if (!userId) return;
  await channel.thread.postEphemeral(
    userId,
    refused.reason ?? "We couldn’t verify your response. Please try again.",
  );
}

async function postThreadCards(
  requests: readonly Interaction[],
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
): Promise<void> {
  const { channel } = ctx;
  const channelId = channel.state.channelId;
  if (requests.length === 0) return;
  if (!channelId) {
    log.warn("thread input requests not delivered because the session has no Slack channel", {
      requestIds: requests.map((r) => r.interactionId),
      sessionId: ctx.session.id,
    });
    return;
  }
  const route = channel.slack.codeChannel ? slackSessionTargetOf(channel.slack) : undefined;
  const entries = requests.map((r) => ({
    interactionId: r.interactionId,
    ...renderRequestCard(chain, cardOf(r, "thread", ctx), route),
  }));
  const post = async (m: SlackCardMessage) =>
    (await channel.thread.post({ blocks: [...m.blocks], text: m.text })).id;
  const detailsTs = new Map<string, string>();
  await postGroups(entries, "details", post, (parts, ts) => {
    for (const p of parts) detailsTs.set(p.interactionId, ts);
  });
  await postGroups(entries, "controls", post, (parts, ts) => {
    remember(channel.state, {
      channelId,
      destination: "thread",
      requests: parts.map(({ interactionId, message }) => ({
        blocks: message.blocks,
        ...(detailsTs.get(interactionId) && { detailsTs: detailsTs.get(interactionId) }),
        interactionId,
      })),
      ...(route && { route }),
      ts,
    });
  });
}

async function postGroups(
  entries: readonly (RenderedCard & { readonly interactionId: string })[],
  kind: "controls" | "details",
  post: (m: SlackCardMessage) => Promise<string>,
  posted: (
    parts: readonly { readonly interactionId: string; readonly message: SlackCardMessage }[],
    ts: string,
  ) => void,
): Promise<void> {
  const send = async (
    parts: readonly { readonly interactionId: string; readonly message: SlackCardMessage }[],
  ) => {
    const ts = await post({
      blocks: parts.flatMap((p) => p.message.blocks),
      text: truncateMessageText(parts.map((p) => p.message.text).join("\n")),
    });
    if (ts) posted(parts, ts);
  };
  const extraLimit = kind === "controls" ? 2000 : Infinity;
  for (const group of groupParts(entries, (e) => e.parts[kind], extraLimit)) {
    try {
      await send(group);
    } catch (error) {
      const members = entries.filter((e) => group.some((p) => p.interactionId === e.interactionId));
      if (
        refusedPayloadError(error) === undefined ||
        members.every((e) => sameJson(e.parts[kind], e.fallback[kind]))
      ) {
        throw error;
      }
      logError(log, "Slack refused rendered input requests; posting eve's defaults", error);
      for (const retry of groupParts(members, (e) => e.fallback[kind], extraLimit))
        await send(retry);
    }
  }
}

function groupParts<T extends { readonly interactionId: string }>(
  entries: readonly T[],
  messageOf: (entry: T) => SlackCardMessage | undefined,
  extraLimit: number,
) {
  const groups: { readonly interactionId: string; readonly message: SlackCardMessage }[][] = [];
  let blocks = 0;
  let extra = 0;
  for (const entry of entries) {
    const message = messageOf(entry);
    if (!message) continue;
    const excess = Math.max(0, JSON.stringify(message.blocks).length - 1000);
    const current = groups.at(-1);
    if (
      current &&
      blocks + message.blocks.length <= SLACK_MAX_BLOCKS_PER_MESSAGE &&
      extra + excess <= extraLimit
    ) {
      current.push({ interactionId: entry.interactionId, message });
      blocks += message.blocks.length;
      extra += excess;
    } else {
      groups.push([{ interactionId: entry.interactionId, message }]);
      blocks = message.blocks.length;
      extra = excess;
    }
  }
  return groups;
}

async function postPrivateCard(
  request: Interaction,
  destination: PrivateDestination,
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
): Promise<void> {
  const { channel } = ctx;
  const reviewer = reviewerOf(ctx);
  if (!reviewer) {
    log.warn(`${destination} input request not delivered because no reviewer was resolved`, {
      requestId: request.interactionId,
      sessionId: ctx.session.id,
    });
    return;
  }
  const route = slackSessionTargetOf(channel.slack);
  const card = renderRequestCard(chain, cardOf(request, destination, ctx), route);
  const announce = async () => {
    try {
      const a = await channel.thread.post(
        `Waiting on ${request.request.kind === "approval" ? "approval" : "a response"} from <@${reviewer}>…`,
      );
      return a.id || undefined;
    } catch (error) {
      logError(log, "failed to announce private input request", error, {
        requestId: request.interactionId,
        sessionId: ctx.session.id,
      });
      return undefined;
    }
  };

  let announcementTs: string | undefined;
  let delivery: {
    readonly blocks: readonly BlockKitBlock[];
    readonly channelId: string;
    readonly detailsTs?: string;
    readonly ts: string;
  };
  if (destination === "ephemeral") {
    announcementTs = await announce();
    try {
      delivery = await deliverEphemeral(ctx, channel.slack.channelId, reviewer, card);
    } catch (error) {
      if (announcementTs && channel.state.channelId) {
        await callSlack(channel, "chat.delete", request.interactionId, {
          channel: channel.state.channelId,
          ts: announcementTs,
        });
      }
      throw error;
    }
  } else {
    delivery = await deliverDirectMessage(
      channel.slack,
      reviewer,
      channel.state.triggeringMessageTs ?? channel.slack.threadTs,
      card,
    );
    announcementTs = await announce();
  }
  remember(channel.state, {
    ...(announcementTs && { announcementTs }),
    channelId: delivery.channelId,
    destination,
    requests: [
      {
        blocks: delivery.blocks,
        ...(delivery.detailsTs && { detailsTs: delivery.detailsTs }),
        interactionId: request.interactionId,
      },
    ],
    route,
    ts: delivery.ts,
  });
}

async function deliverDirectMessage(
  slack: SlackEventContext["slack"],
  reviewer: string,
  previewMessageTs: string,
  card: RenderedCard,
) {
  const open = await slack.request("conversations.open", { users: reviewer });
  const channelId =
    open.ok === true ? (open.channel as { id?: unknown } | undefined)?.id : undefined;
  if (typeof channelId !== "string" || !channelId) {
    throw new Error(`Slack conversations.open failed: ${open.error ?? "unknown_error"}`);
  }
  const postedIds: string[] = [];
  const post = async (body: Record<string, unknown>): Promise<string> => {
    const res = await slack.request("chat.postMessage", {
      channel: channelId,
      unfurl_links: false,
      unfurl_media: false,
      ...body,
    });
    if (res.ok !== true || typeof res.ts !== "string" || !res.ts) {
      throw Object.assign(
        new Error(`Slack chat.postMessage failed: ${res.error ?? "unknown_error"}`),
        { response: res },
      );
    }
    postedIds.push(res.ts);
    return res.ts;
  };
  const postPart = async (m: SlackCardMessage) => ({
    blocks: m.blocks,
    ts: await post({ blocks: m.blocks, text: m.text }),
  });
  try {
    if (slack.channelId && previewMessageTs) {
      const p = await slack.request("chat.getPermalink", {
        channel: slack.channelId,
        message_ts: previewMessageTs,
      });
      if (p.ok === true && typeof p.permalink === "string") {
        await post({ markdown_text: p.permalink, unfurl_links: true });
      }
    }
    const details = card.parts.details
      ? await sendWithFallback(postPart, card.parts.details, card.fallback.details)
      : undefined;
    const controls = (await sendWithFallback(
      postPart,
      card.parts.controls,
      card.fallback.controls,
    ))!;
    return {
      blocks: controls.blocks,
      channelId,
      ...(details && { detailsTs: details.ts }),
      ts: controls.ts,
    };
  } catch (error) {
    await Promise.allSettled(
      postedIds.map((ts) =>
        slack.request("chat.delete", { channel: channelId, ts }).catch(() => {}),
      ),
    );
    throw error;
  }
}

async function deliverEphemeral(
  ctx: RequestCardContext,
  channelId: string,
  reviewer: string,
  card: RenderedCard,
) {
  const merge = ({ controls, details }: SlackInteractionCardParts): SlackCardMessage =>
    details ? { blocks: [...details.blocks, ...controls.blocks], text: controls.text } : controls;
  const posted = (await sendWithFallback(
    async (m) => ({
      blocks: m.blocks,
      ts: (
        await ctx.channel.thread.postEphemeral(reviewer, { blocks: [...m.blocks], text: m.text })
      ).id,
    }),
    merge(card.parts),
    merge(card.fallback),
  ))!;
  return { blocks: posted.blocks, channelId, ts: posted.ts };
}

async function writeRequests(
  ctx: RequestCardContext,
  chain: SlackInteractionCardChain,
  record: SlackInteractionCardRecord,
  ids: readonly string[],
): Promise<SlackInteractionCardRecord> {
  if (record.destination === "ephemeral") return record;
  const tables = sessionTables(ctx.view);
  const changes = ids.flatMap((id) => {
    const interaction = interactionOf(tables, id);
    if (!interaction) return [];
    const card = renderRequestCard(
      chain,
      cardOf(interaction, record.destination, ctx),
      record.route,
    );
    const fallback = card.fallback.controls;
    const compactBlocks = fallback.blocks.filter((b) => eveControls(b).length > 0);
    return [
      {
        compact: compactBlocks.length ? { ...fallback, blocks: compactBlocks } : fallback,
        fallback,
        interactionId: id,
        rendered: card.parts.controls,
      },
    ];
  });
  const blocksOf = (reqs: readonly SlackInteractionCardRequest[]) => reqs.flatMap((r) => r.blocks);
  const candidates = (["rendered", "fallback", "compact"] as const)
    .map((kind) => {
      const texts: string[] = [];
      const requests = record.requests.map((r) => {
        const change = changes.find((c) => c.interactionId === r.interactionId);
        if (!change) return r;
        texts.push(change[kind].text);
        return { ...r, blocks: change[kind].blocks };
      });
      return { kind, requests, text: truncateMessageText(texts.join("\n")) };
    })
    .filter((c) => blocksOf(c.requests).length <= SLACK_MAX_BLOCKS_PER_MESSAGE);
  const [first, ...rest] = candidates;
  if (!first) return record;
  if (first.kind !== "rendered") {
    log.warn("input request card would pass Slack's 50 blocks; using eve's default", {
      fallback: first.kind,
      requestIds: ids,
    });
  }
  if (sameJson(blocksOf(first.requests), blocksOf(record.requests))) return record;
  const update = (m: (typeof candidates)[number]) =>
    callSlack(ctx.channel, "chat.update", ids.join(","), {
      blocks: blocksOf(m.requests),
      channel: record.channelId,
      text: m.text,
      ts: record.ts,
    });
  const res = await update(first);
  if (res === "ok") return { ...record, requests: first.requests };
  const retry = rest.find((c) => !sameJson(blocksOf(c.requests), blocksOf(first.requests)));
  if (res !== "refused" || !retry || sameJson(blocksOf(retry.requests), blocksOf(record.requests)))
    return record;
  return (await update(retry)) === "ok" ? { ...record, requests: retry.requests } : record;
}

async function retireDetails(
  channel: SlackEventContext,
  record: SlackInteractionCardRecord,
  detailsTs: string,
) {
  const records = channel.state.interactionCards ?? [];
  const covered = records.flatMap((c) => c.requests.filter((r) => r.detailsTs === detailsTs));
  if (covered.length === 0 || covered.some((r) => r.settled !== true)) return;
  await callSlack(channel, "chat.delete", detailsTs, { channel: record.channelId, ts: detailsTs });
  channel.state.interactionCards = records.map((c) => ({
    ...c,
    requests: c.requests.map((r) => {
      if (r.detailsTs !== detailsTs) return r;
      const { detailsTs: _, ...rest } = r;
      return rest;
    }),
  }));
}

async function callSlack(
  channel: SlackEventContext,
  operation: "chat.delete" | "chat.update",
  requestId: string,
  body: Record<string, unknown>,
): Promise<"ok" | "refused" | "failed"> {
  try {
    const res = await channel.slack.request(operation, body);
    if (res.ok === true) return "ok";
    log.warn("failed to update input request message", { error: res.error, operation, requestId });
    return isRefusedPayloadCode(res.error) ? "refused" : "failed";
  } catch (error) {
    logError(log, "failed to update input request message", error, { operation, requestId });
    return "failed";
  }
}

function renderRequestCard(
  chain: SlackInteractionCardChain,
  card: SlackInteractionCard,
  route?: SlackHitlRoute,
): RenderedCard {
  const fallback = defaultInteractionCard(card, route);
  const { interactionId } = card.interaction;
  try {
    const parts = JSON.parse(
      JSON.stringify(chain(card, (next) => defaultInteractionCard(next, route))),
    ) as SlackInteractionCardParts;
    const problem = invalidCardReason(parts, fallback);
    if (!problem) return { fallback, parts };
    log.warn("interactionCard result rejected; using eve's default", { interactionId, problem });
  } catch (error) {
    logError(log, "interactionCard renderer failed; using eve's default", error, { interactionId });
  }
  return { fallback, parts: fallback };
}

function invalidCardReason(
  parts: SlackInteractionCardParts,
  fallback: SlackInteractionCardParts,
): string | undefined {
  for (const [name, m] of [
    ["controls", parts.controls],
    ["details", parts.details],
  ] as const) {
    if (m === undefined && name === "details") continue;
    if (!m || typeof m !== "object" || !Array.isArray(m.blocks) || typeof m.text !== "string") {
      return `${name} is not a message with blocks and text`;
    }
    if (m.blocks.length > SLACK_MAX_BLOCKS_PER_MESSAGE) {
      return `${name} has more than ${SLACK_MAX_BLOCKS_PER_MESSAGE} blocks`;
    }
  }
  if (parts.details && eveControls(parts.details.blocks).length > 0)
    return "details hold eve controls";
  const expected = eveControls(fallback.controls.blocks);
  const actual = eveControls(parts.controls.blocks);
  if (expected.length !== actual.length || expected.some((c, i) => c !== actual[i])) {
    return expected.length === 0
      ? "controls of an answered or settled request hold eve controls"
      : "controls don't hold exactly eve's controls";
  }
  return undefined;
}

function eveControls(value: unknown): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const el = node as { action_id?: unknown; options?: unknown; value?: unknown };
    if (
      typeof el.action_id === "string" &&
      (isHitlAction(el.action_id) || isFreeformAction(el.action_id))
    ) {
      const options = Array.isArray(el.options)
        ? el.options.map((o) => (o as { value?: unknown }).value).sort()
        : null;
      found.push(JSON.stringify([el.action_id, el.value ?? null, options]));
    }
    Object.values(node).forEach(walk);
  };
  walk(value);
  return found.sort();
}

async function sendWithFallback<T>(
  send: (m: SlackCardMessage) => Promise<T>,
  message: SlackCardMessage,
  fallback: SlackCardMessage | undefined,
): Promise<T | undefined> {
  try {
    return await send(message);
  } catch (error) {
    if (refusedPayloadError(error) === undefined || sameJson(message, fallback)) throw error;
    logError(log, "Slack rejected a rendered input request; sending eve's default", error);
    return fallback ? await send(fallback) : undefined;
  }
}

function endingOf(interaction: Interaction): { readonly label: string; readonly text: string } {
  const { answer, outcome, request } = interaction;
  if (answer !== undefined) {
    const label =
      request.options?.find((c) => c.id === answer.optionId)?.label ??
      answer.text ??
      answer.optionId ??
      "Answered";
    return { label, text: `Answered: ${escapeSlackText(label)}` };
  }
  const label =
    outcome === "accepted" ? "Accepted" : outcome === "declined" ? "Declined" : "No longer needed";
  return { label, text: label };
}

function threadNoteEndingOf(interaction: Interaction): string {
  const { answer, request } = interaction;
  if (answer === undefined) return endingOf(interaction).text;
  const option =
    request.kind === "approval"
      ? request.options?.find((c) => c.id === answer.optionId)
      : undefined;
  return option ? `Answered: ${escapeSlackText(option.label)}` : "Answered";
}

function cardOf(
  interaction: Interaction,
  destination: SlackApprovalChannel,
  ctx: RequestCardContext,
): SlackInteractionCard {
  const tables = sessionTables(ctx.view);
  const standing = standingOf(tables, interaction);
  const answeredBy = standing.responseId
    ? slackUserIdForPrincipal(ctx.channel.state, responderOf(tables, standing.responseId)?.id)
    : undefined;
  return {
    ...(answeredBy !== undefined && { answeredBy }),
    audience:
      destination === "thread" ? normalizeChannelAudience(ctx.channel.state.audience) : "private",
    destination,
    interaction: standing.interaction,
    view: ctx.view,
  };
}

function standingOf(tables: SessionView, interaction: Interaction) {
  const { interactionId } = interaction;
  if (interaction.status === "settled") {
    const cause = tables.interactions[interactionId]?.cause;
    const decided =
      interaction.answer !== undefined && cause !== undefined && "responseId" in cause;
    return { interaction, responseId: decided ? cause.responseId : undefined };
  }
  const { answer: _, ...open } = interaction;
  const admitted = Object.values(tables.responses).findLast(
    (r) => r.interactionId === interactionId && r.status === "admitted" && r.value !== undefined,
  );
  return admitted?.value
    ? {
        interaction: { ...open, answer: { ...admitted.value, interactionId } },
        responseId: admitted.responseId,
      }
    : { interaction: open, responseId: undefined };
}

function reviewerOf(ctx: RequestCardContext) {
  return slackUserIdFromAuthContext(ctx.session.auth.current) ?? ctx.channel.state.triggeringUserId;
}

function forgetSettledCards(ctx: RequestCardContext): void {
  const records = ctx.channel.state.interactionCards;
  if (!records?.length) return;
  const tables = sessionTables(ctx.view);
  const line = ctx.position.line;
  const live = records.filter((rec) =>
    rec.requests.some((r) => {
      const row = tables.interactions[r.interactionId];
      return row !== undefined && (row.status === "open" || (row.closedAt ?? line) >= line);
    }),
  );
  if (live.length !== records.length) ctx.channel.state.interactionCards = live;
}

function recordOf(state: SlackChannelState, interactionId: string) {
  return state.interactionCards?.find((c) =>
    c.requests.some((r) => r.interactionId === interactionId),
  );
}

function remember(state: SlackChannelState, record: SlackInteractionCardRecord) {
  state.interactionCards = [...(state.interactionCards ?? []), record];
}

function replace(
  state: SlackChannelState,
  record: SlackInteractionCardRecord,
  next: SlackInteractionCardRecord | undefined,
) {
  state.interactionCards = (state.interactionCards ?? []).flatMap((c) =>
    c.ts !== record.ts || c.channelId !== record.channelId ? [c] : next ? [next] : [],
  );
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
