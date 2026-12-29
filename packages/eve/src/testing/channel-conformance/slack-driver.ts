import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { type SlackChannelConfig, slackChannel } from "#channels/slack/index.js";
import { ANSWER_ACTION_PREFIX } from "#channels/slack/hitl.js";
import { SIGN_IN_CANCEL_ACTION_ID } from "#channels/slack/sign-in-cancel.js";
import { extractMessageActions } from "#channels/slack/testing/actions.js";
import {
  createSlackSimulator,
  type SlackSimulatedAction,
  type SlackSimulatorMethodHandler,
} from "#channels/slack/testing/index.js";
import {
  type ChannelDriver,
  type Person,
  type Surface,
  type PlatformCall,
  type RenderedOption,
  linkTargets,
  type SentFile,
} from "#testing/channel-conformance/harness.js";

const SIGNING_SECRET = "slack-conformance-secret";
const PERSON = "U_ALICE";
const BOT = "U_EVE";
const PEOPLE = {
  alice: { id: PERSON, name: "alice" },
  bob: { id: "U_BOB", name: "bob" },
} as const;
let nextChannel = 0;
const TEAM = "T01";

interface ResponseUrlBody {
  readonly delete_original?: boolean;
  readonly message_ts: string;
}

interface SlackMessageBody {
  readonly blocks?: readonly BlockKitBlock[];
  readonly markdown_text?: string;
  readonly text?: string;
  readonly ts?: string;
  readonly user?: string;
}

function rejectCodeChannelThreadPost(): SlackSimulatorMethodHandler {
  return ({ body, next }) =>
    body.thread_ts !== undefined ? { error: "thread_not_found", ok: false } : next();
}

export function slackDriver(
  conversation: Exclude<Surface, "public"> | "code-channel" = "shared",
  config: Pick<SlackChannelConfig, "onAnswers" | "renderers"> = {},
): ChannelDriver {
  const dm = conversation === "private";
  const codeChannel = conversation === "code-channel";
  const surface: Surface = dm ? "private" : "shared";
  nextChannel += 1;
  const CHANNEL = `${dm ? "D" : codeChannel ? "C_CODE" : "C"}${String(nextChannel).padStart(3, "0")}`;
  const threadTs = "1700000000.000001";
  const blockedFileIds = new Set<string>();
  let sequence = 0;
  let threadStarted = false;

  const sim = createSlackSimulator({
    botId: "B_EVE",
    botToken: "xoxb-conformance",
    botUserId: BOT,
    channels: [
      {
        ...(codeChannel && { codeChannel: true }),
        ...(dm && { dmUserId: PERSON }),
        id: CHANNEL,
        kind: dm ? "im" : "public",
        name: dm ? "dm-alice" : codeChannel ? "code-channel" : "conformance",
      },
    ],
    ...(codeChannel && {
      methods: {
        "chat.postEphemeral": rejectCodeChannelThreadPost(),
        "chat.postMessage": rejectCodeChannelThreadPost(),
        "chat.update": rejectCodeChannelThreadPost(),
      },
    }),
    signingSecret: SIGNING_SECRET,
    teamId: TEAM,
    users: [
      { id: PEOPLE.alice.id, name: PEOPLE.alice.name, realName: "Alice" },
      { id: PEOPLE.bob.id, name: PEOPLE.bob.name, realName: "Bob" },
    ],
  });

  function nextTs(): string {
    sequence += 1;
    return `1700000001.${String(sequence).padStart(6, "0")}`;
  }

  function extractCallOptions(call: PlatformCall, prompt?: string): RenderedOption[] {
    const body = call.body as SlackMessageBody;
    const blocks = body.blocks;
    const messageTs = messageTsOf(call);
    if (blocks === undefined || blocks.length === 0 || messageTs === undefined) return [];
    const actions = extractMessageActions({
      blocks,
      channelId: CHANNEL,
      ...(call.method === "chat.postEphemeral" &&
        typeof body.user === "string" && { ephemeralUserId: body.user }),
      reactions: [],
      text: body.markdown_text ?? body.text ?? "",
      ...(!codeChannel && { threadTs }),
      ts: messageTs,
    }).filter(
      (action) =>
        action.actionId.startsWith(ANSWER_ACTION_PREFIX) ||
        action.actionId === SIGN_IN_CANCEL_ACTION_ID,
    );
    if (prompt === undefined) {
      return actions.map((action) => ({ handle: action, label: action.label }));
    }
    const matchingCard = actions.filter((action) =>
      blocks.some(
        (block) =>
          JSON.stringify(block).includes(prompt) && JSON.stringify(block).includes(action.actionId),
      ),
    );
    const chosen = matchingCard.length > 0 ? matchingCard : actions;
    return chosen.map((action) => ({ handle: action, label: action.label }));
  }

  return {
    name: dm ? "slack-dm" : codeChannel ? "slack-code-channel" : "slack",
    personId: PERSON,
    space: {
      id: `slack:${TEAM}:${CHANNEL}`,
      type: dm ? "direct" : "shared",
      visibility: dm ? "private" : "public",
      workspaceId: `slack:${TEAM}`,
    },
    capabilities: dm
      ? ["attachments", "buttons", "sign-in-cancel", "text-replies"]
      : ["attachments", "another-person", "buttons", "sign-in-cancel", "text-replies"],
    surface,
    createChannel(record) {
      const options = sim.channelOptions();
      const baseFetch = options.api.fetch!;
      let recordedUpTo = 0;
      return slackChannel({
        ...config,
        api: {
          ...options.api,
          fetch: async (input, init) => {
            const requestUrl = new URL(input instanceof Request ? input.url : String(input));
            if (requestUrl.pathname.startsWith("/files/")) {
              const fileId = requestUrl.pathname.slice("/files/".length).split("/")[0] ?? "";
              const response = blockedFileIds.has(fileId)
                ? new Response("Forbidden", { status: 403 })
                : await baseFetch(input, init);
              record({
                body: {},
                method: `GET ${requestUrl.pathname}`,
                response: { ok: response.ok },
              });
              return response;
            }
            const response = await baseFetch(input, init);
            for (const entry of sim.callsSince(recordedUpTo)) {
              recordedUpTo = entry.index + 1;
              record({ body: entry.body, method: entry.method, response: entry.response });
            }
            return response;
          },
        },
        credentials: options.credentials,
        ...(codeChannel && { codeChannels: true }),
      });
    },
    dispose() {},
    message: (text, person, files: readonly SentFile[] = []) => {
      const ts = threadStarted ? nextTs() : threadTs;
      const replyThreadTs = threadStarted && !codeChannel ? threadTs : undefined;
      threadStarted = true;
      const mappedFiles = files.map((file, index) => {
        const id = `F_CONF_${sequence}_${index}`;
        if (file.downloadable === false) blockedFileIds.add(id);
        return {
          bytes: file.bytes,
          id,
          mediaType: file.mediaType,
          name: file.name,
        };
      });
      const mention = !dm && !codeChannel;
      return sim.messageRequest({
        channelId: CHANNEL,
        ...(codeChannel && { codeChannel: true }),
        ...(dm && { dm: true }),
        ...(mappedFiles.length > 0 && { files: mappedFiles }),
        mention,
        text: mention ? `${text}\n<@${BOT}>` : text,
        ...(replyThreadTs !== undefined && { threadTs: replyThreadTs }),
        ts,
        userId: PEOPLE[person].id,
      });
    },
    findOptions(call, prompt) {
      if (!isOkResponse(call)) return undefined;
      const body = call.body as SlackMessageBody;
      if (!isMessageWrite(call) || body.blocks === undefined) return undefined;
      if (!JSON.stringify(body.blocks).includes(prompt)) return undefined;
      return extractCallOptions(call, prompt);
    },
    shownMessage(call) {
      if (!isOkResponse(call)) return undefined;
      const responded = call.body as ResponseUrlBody;
      if (call.method === "response_url" && responded.delete_original === true) {
        return { id: responded.message_ts, options: [], removed: true, text: "" };
      }
      if (!isMessageWrite(call)) return undefined;
      const body = call.body as SlackMessageBody;
      const id = messageTsOf(call);
      if (id === undefined) return undefined;
      return {
        id,
        links: linkTargets(body.blocks ?? []),
        onlyPerson: call.method === "chat.postEphemeral",
        options: extractCallOptions(call),
        text: [body.markdown_text ?? body.text ?? "", ...blockTexts(body.blocks ?? [])].join("\n"),
      };
    },
    personShownAs: [`<@${PERSON}>`],
    press: (option, person: Person) =>
      sim.actionRequest({
        action: option.handle as SlackSimulatedAction,
        userId: PEOPLE[person].id,
      }),
    postedText(call: PlatformCall) {
      if (!isOkResponse(call) || !call.method.startsWith("chat.")) return undefined;
      const body = call.body as SlackMessageBody;
      return body.markdown_text ?? body.text;
    },
  };
}

function isMessageWrite(call: PlatformCall): boolean {
  return (
    call.method === "chat.postMessage" ||
    call.method === "chat.postEphemeral" ||
    call.method === "chat.update"
  );
}

function isOkResponse(call: PlatformCall): boolean {
  const response = call.response;
  return (
    typeof response === "object" &&
    response !== null &&
    "ok" in response &&
    (response as { readonly ok?: unknown }).ok === true
  );
}

function messageTsOf(call: PlatformCall): string | undefined {
  if (call.method === "chat.update") return (call.body as SlackMessageBody).ts;
  const response = call.response as { readonly message_ts?: string; readonly ts?: string };
  return response.ts ?? response.message_ts;
}

function blockTexts(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(blockTexts);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "text" && typeof child === "string" ? [child] : blockTexts(child),
  );
}
