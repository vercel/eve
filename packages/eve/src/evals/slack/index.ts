import { basename, resolve } from "node:path";

import { evalContextCollector } from "#evals/context.js";
import { outputOf } from "#evals/output.js";
import { EvalSessionDriver } from "#evals/session.js";
import { inferMediaType } from "#evals/session-content.js";
import { slackEventCallback, slackSignatureHeaders } from "#evals/slack/envelope.js";
import {
  activeEvalSlackServer,
  slackAppFields,
  slackFile,
  type EvalSlackFile,
  type EvalSlackMessage,
  type EvalSlackServer,
  type EvalSlackWorkspaceState,
} from "#evals/slack/server.js";
import type { EveEvalContext, EveEvalLiveTurn } from "#evals/types.js";
import { SLACK_CHANNEL_DEFAULT_ROUTE } from "#public/channels/slack/constants.js";
import { EVE_DEV_AWAIT_DELIVERIES_HEADER, EVE_DEV_DELIVERIES_HEADER } from "#protocol/routes.js";

/** One message in a {@link SlackEvalThread} fixture. */
export interface SlackEvalMessageFixture {
  /** Slack user ID of the author. */
  readonly user: string;
  readonly text: string;
  /** Message timestamp. Defaults to the thread's `ts` for the first message, and to a fresh timestamp after it. */
  readonly ts?: string;
  /** Names of entries in {@link SlackWorkspaceOptions.files} attached to the message. */
  readonly files?: readonly string[];
}

/** A Slack thread that exists before the eval starts. */
export interface SlackEvalThread {
  /** Slack channel ID. IDs starting with `D` are direct messages. */
  readonly channel: string;
  /** Timestamp of the thread's root message. */
  readonly ts: string;
  /** The root message first, then its replies. */
  readonly messages: readonly SlackEvalMessageFixture[];
}

/** The Slack workspace an eval drives. */
export interface SlackWorkspaceOptions {
  /** Slack user IDs mapped to their display names, served by `users.info`. */
  readonly users?: Readonly<Record<string, string>>;
  /** The route of the Slack channel to drive, as set by `slackChannel({ route })`. Defaults to `"/eve/v1/slack"`. */
  readonly route?: string;
  /** The bot's Slack user ID. Defaults to `"U_BOT"`. */
  readonly botUserId?: string;
  readonly threads?: readonly SlackEvalThread[];
  /** File names mapped to paths relative to the app root, served as Slack file downloads. */
  readonly files?: Readonly<Record<string, string>>;
}

/** A person's message posted in a channel or thread. */
export interface SlackEvalPostInput {
  readonly user: string;
  readonly channel: string;
  /** Thread to post in. Omit to start a new thread. */
  readonly threadTs?: string;
  readonly text: string;
  readonly files?: readonly string[];
  /**
   * The Slack app the person posted through with their own user token. Slack
   * then marks the event with the app's `app_id`, `bot_id`, and
   * `bot_profile`, while `user` stays the person.
   */
  readonly app?: SlackEvalApp;
}

/** A Slack app a person posts through. */
export interface SlackEvalApp {
  /** The app's name, as Slack shows it in `bot_profile.name`. */
  readonly name: string;
  /** Defaults to an ID derived from the name. */
  readonly appId?: string;
  /** Defaults to an ID derived from the name. */
  readonly botId?: string;
}

/** A person's edit of one of their messages. */
export interface SlackEvalEditInput {
  readonly user: string;
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
}

/** A session delivery the Slack channel made for one Slack event. */
export interface SlackEvalSessionDelivery {
  readonly sessionId: string;
  readonly deliveryId: string;
}

/** What the agent's Slack channel did with one Slack event. */
export interface SlackEvalDelivery {
  /** Timestamp of the message the event created or changed. */
  readonly ts: string;
  /** Session deliveries the channel's hooks made. Empty when a hook dropped the event. */
  readonly deliveries: readonly SlackEvalSessionDelivery[];
}

/** A mention's turn, live while the agent works. */
export interface SlackEvalMention extends EveEvalLiveTurn {
  /** Timestamp of the mention message. */
  readonly ts: string;
  readonly deliveries: readonly SlackEvalSessionDelivery[];
}

/** A message in the fake Slack workspace, as Slack shows it now. */
export interface SlackEvalPost {
  readonly ts: string;
  readonly threadTs?: string;
  readonly user: string;
  /** `true` when the agent's bot posted it. */
  readonly fromBot: boolean;
  /** The message text: `markdown_text` when the bot sent one, else `text`. */
  readonly text: string;
  readonly blocks?: readonly unknown[];
}

/** A Slack Web API call the agent made. */
export interface SlackEvalApiCall {
  readonly method: string;
  readonly body: Readonly<Record<string, unknown>>;
}

/** A fake Slack workspace connected to the agent's Slack channel. */
export interface SlackEvalWorkspace {
  readonly teamId: string;
  readonly botUserId: string;
  /**
   * Sends an `app_mention` event and returns the turn of the session it
   * reached. Throws when the channel delivered it to no session; use
   * {@link SlackEvalWorkspace.sendMention} when the channel may drop it.
   */
  mention(input: SlackEvalPostInput): Promise<SlackEvalMention>;
  /** Sends an `app_mention` event and returns what the channel did with it, without following a turn. */
  sendMention(input: SlackEvalPostInput): Promise<SlackEvalDelivery>;
  /** Sends a `message` event without mentioning the bot. */
  message(input: SlackEvalPostInput): Promise<SlackEvalDelivery>;
  /** Edits a message and sends the `message_changed` event. */
  edit(input: SlackEvalEditInput): Promise<SlackEvalDelivery>;
  /** Messages in a channel or thread, oldest first, after the bot's updates and deletes. */
  posts(filter: {
    readonly channel: string;
    readonly threadTs?: string;
    readonly from?: "bot" | (string & {});
  }): readonly SlackEvalPost[];
  /** Slack Web API calls the agent made, optionally for one method. */
  calls(method?: string): readonly SlackEvalApiCall[];
}

let nextWorkspace = 0;

/**
 * Connects the agent's Slack channel to a fake Slack workspace and returns a
 * handle that sends Slack events the way Slack does. The channel runs its own
 * verification, hooks, formatting, and turn policy; its Web API calls reach the
 * fake workspace. Requires a local `eve eval` target.
 */
export async function slackWorkspace(
  t: EveEvalContext,
  options: SlackWorkspaceOptions = {},
): Promise<SlackEvalWorkspace> {
  if (t.target.kind !== "local") {
    throw new Error(
      'slackWorkspace() requires the local target `eve eval` starts. Skip the eval when t.target.kind is not "local".',
    );
  }
  const server = activeEvalSlackServer();
  if (server === undefined) {
    throw new Error(
      "slackWorkspace() requires `slackWorkspace: true` in evals.config.ts, so `eve eval` starts the fake Slack workspace.",
    );
  }
  nextWorkspace += 1;
  const state: EvalSlackWorkspaceState = {
    botUserId: options.botUserId ?? "U_BOT",
    calls: [],
    refused: [],
    channels: new Map(),
    files: new Map(),
    teamId: `T_EVAL${String(nextWorkspace).padStart(4, "0")}`,
    users: options.users ?? {},
  };
  const files = new Map<string, EvalSlackFile>();
  for (const [name, path] of Object.entries(options.files ?? {})) {
    const file = {
      id: `F${state.teamId}${files.size + 1}`,
      mimetype: inferMediaType(path),
      name: basename(name),
      path: resolve(process.cwd(), path),
    };
    files.set(name, file);
    state.files.set(file.id, file);
  }
  const filesNamed = (names: readonly string[] | undefined) =>
    names?.map((name) => {
      const file = files.get(name);
      if (file === undefined) throw new Error(`Slack eval file "${name}" is not in options.files.`);
      return file;
    });

  for (const thread of options.threads ?? []) {
    const messages = state.channels.get(thread.channel) ?? [];
    thread.messages.forEach((message, index) => {
      const ts = message.ts ?? (index === 0 ? thread.ts : server.nextTs());
      messages.push({
        files: filesNamed(message.files),
        text: message.text,
        threadTs: thread.ts,
        ts,
        user: message.user,
      });
    });
    state.channels.set(thread.channel, messages);
  }
  server.register(state);
  evalContextCollector(t)?.recordScoped(
    {
      name: "slackWorkspace: no unsupported Slack Web API calls",
      evaluate: () =>
        state.refused.length === 0
          ? { score: 1 }
          : {
              score: 0,
              message: `The agent called Slack Web API methods the eval workspace does not implement: ${[...new Set(state.refused)].join(", ")}.`,
            },
    },
    (result) => ({ ...result, output: outputOf(result) }),
  );
  const route = options.route ?? SLACK_CHANNEL_DEFAULT_ROUTE;

  const post = async (input: SlackEvalPostInput, mention: boolean) => {
    const ts = server.nextTs();
    const text = mention ? `<@${state.botUserId}> ${input.text}` : input.text;
    const app = evalApp(input.app);
    const message: EvalSlackMessage = {
      ...(app !== undefined && { app }),
      files: filesNamed(input.files),
      text,
      threadTs: input.threadTs,
      ts,
      user: input.user,
    };
    state.channels.set(input.channel, [...(state.channels.get(input.channel) ?? []), message]);
    const deliveries = await deliver(t, server, state, route, {
      channel_type: input.channel.startsWith("D") ? "im" : "channel",
      ...(input.threadTs !== undefined && { thread_ts: input.threadTs }),
      ...(message.files !== undefined && { files: message.files.map(slackFile) }),
      ...slackAppFields(app),
      channel: input.channel,
      event_ts: ts,
      text,
      ts,
      type: mention ? "app_mention" : "message",
      user: input.user,
    });
    return { deliveries, ts };
  };

  return {
    botUserId: state.botUserId,
    teamId: state.teamId,
    async mention(input) {
      const { deliveries, ts } = await post(input, true);
      const first = deliveries[0];
      if (first === undefined) {
        throw new Error(
          `The Slack channel delivered the mention in ${input.channel} to no session. Did onAppMention return null?`,
        );
      }
      const session = t.target.attach(first.sessionId);
      if (!(session instanceof EvalSessionDriver)) {
        throw new Error("slackWorkspace() needs the eval runner's session driver.");
      }
      return Object.assign(session.followDelivery(first.deliveryId), { deliveries, ts });
    },
    async sendMention(input) {
      return await post(input, true);
    },
    async message(input) {
      return await post(input, false);
    },
    async edit(input) {
      const messages = state.channels.get(input.channel) ?? [];
      const message = messages.find((candidate) => candidate.ts === input.ts);
      if (message === undefined) {
        throw new Error(`No Slack message ${input.ts} in ${input.channel} to edit.`);
      }
      const previous = slackMessageEvent(message);
      const editedTs = server.nextTs();
      message.text = input.text;
      message.edited = { ts: editedTs, user: input.user };
      const deliveries = await deliver(t, server, state, route, {
        channel: input.channel,
        channel_type: input.channel.startsWith("D") ? "im" : "channel",
        event_ts: editedTs,
        hidden: true,
        message: slackMessageEvent(message),
        previous_message: previous,
        subtype: "message_changed",
        ts: editedTs,
        type: "message",
      });
      return { deliveries, ts: input.ts };
    },
    posts(filter) {
      return (state.channels.get(filter.channel) ?? [])
        .filter(
          (message) =>
            filter.threadTs === undefined ||
            message.ts === filter.threadTs ||
            message.threadTs === filter.threadTs,
        )
        .filter((message) =>
          filter.from === undefined
            ? true
            : filter.from === "bot"
              ? message.botId !== undefined
              : message.user === filter.from,
        )
        .map((message) => ({
          ...(message.blocks !== undefined && { blocks: message.blocks }),
          fromBot: message.botId !== undefined,
          text: message.markdownText ?? message.text,
          ...(message.threadTs !== undefined && { threadTs: message.threadTs }),
          ts: message.ts,
          user: message.user,
        }));
    },
    calls(method) {
      return state.calls.filter((call) => method === undefined || call.method === method);
    },
  };
}

function evalApp(app: SlackEvalApp | undefined) {
  if (app === undefined) return undefined;
  const id = app.name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return { appId: app.appId ?? `A${id}`, botId: app.botId ?? `B${id}`, name: app.name };
}

function slackMessageEvent(message: EvalSlackMessage): Record<string, unknown> {
  return {
    ...slackAppFields(message.app),
    ...(message.edited !== undefined && { edited: { ...message.edited } }),
    ...(message.files !== undefined && { files: message.files.map(slackFile) }),
    text: message.text,
    ...(message.threadTs !== undefined && { thread_ts: message.threadTs }),
    ts: message.ts,
    type: "message",
    user: message.user,
  };
}

let nextEvent = 0;

async function deliver(
  t: EveEvalContext,
  server: EvalSlackServer,
  state: EvalSlackWorkspaceState,
  route: string,
  event: Record<string, unknown>,
): Promise<readonly SlackEvalSessionDelivery[]> {
  nextEvent += 1;
  const body = JSON.stringify(
    slackEventCallback({
      botUserId: state.botUserId,
      event,
      eventId: `Ev${state.teamId}${nextEvent}`,
      teamId: state.teamId,
    }),
  );
  const response = await t.target.fetch(route, {
    body,
    headers: {
      ...slackSignatureHeaders(server.signingSecret, body, "application/json"),
      [EVE_DEV_AWAIT_DELIVERIES_HEADER]: "1",
    },
    method: "POST",
    signal: t.abortSignal,
  });
  if (!response.ok) {
    throw new Error(
      `The Slack channel answered the ${String(event.type)} event with HTTP ${response.status}: ${await response.text()}`,
    );
  }
  await response.body?.cancel();
  const header = response.headers.get(EVE_DEV_DELIVERIES_HEADER);
  if (header === null) {
    throw new Error(
      "The target did not report the Slack event's deliveries. slackWorkspace() needs a dev server started by `eve eval`.",
    );
  }
  return JSON.parse(header) as SlackEvalSessionDelivery[];
}
