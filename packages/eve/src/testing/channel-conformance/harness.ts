import { internalSession } from "#channel/session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Delivery } from "#shared/delivery.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { endsTurn } from "#client/session-utils.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import { classifyRecord } from "#protocol/session-events/envelope.js";
import { createEventReader } from "#protocol/session-lines.js";
import { idle } from "#protocol/session-projection/ui-selectors.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { type CompiledChannel, isCompiledChannel } from "#channel/compiled-channel.js";
import { type RouteHandlerArgs, isHttpRouteDefinition } from "#channel/routes.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { createAttachSessionFn, type Session } from "#channel/session.js";
import { attachRouteSessionCreator } from "#channel/route-context.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { ConversationSpace } from "#context/conversation-context.js";
import { eveChannel } from "#channels/eve.js";
import { z } from "#compiled/zod/index.js";
import type { ApprovalPrompt, ApprovalResponsePolicy } from "#approval/definition.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";
import { defineWorkflowTool } from "#public/tools/index.js";
import {
  askDayAndTimeWorkflow,
  askRetroDayWorkflow,
} from "#testing/channel-conformance/question-workflows.js";
import { conformanceHost, type ConformanceHost, type TestHostKind } from "./hosts.js";
import {
  type ConnectionAuthorizationChallenge,
  ConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { handleConnectionCallbackRequest } from "#execution/connections/callback-route.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import type { AgentLimitsDefinition } from "#shared/agent-definition.js";
import { defineInteractiveAuthorization } from "#shared/connection-types.js";

export interface PlatformCall {
  readonly body: unknown;
  readonly method: string;
  readonly response: unknown;
}

export interface RenderedOption {
  readonly label: string;
  readonly handle: unknown;
}

export function numberedOptions(text: string): RenderedOption[] {
  return text
    .split("\n")
    .map((line) => /^\s*\d+[.)]\s*(.+?)\s*$/u.exec(line)?.[1])
    .filter((label): label is string => label !== undefined)
    .map((line) => line.split(" - ", 1)[0]!)
    .map((label) => ({ handle: label, label }));
}

export interface ShownMessage {
  readonly id: string;
  readonly text: string;
  readonly options: readonly RenderedOption[];
  readonly links?: readonly string[];
  readonly onlyPerson?: boolean;
  readonly removed?: true;
}

export interface ShownText {
  readonly text: string;
  readonly onlyPerson: boolean;
  readonly options: readonly RenderedOption[];
}

export function linkTargets(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(linkTargets);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === "url" && typeof child === "string" ? [child] : linkTargets(child),
  );
}

export type ChannelCapability =
  | "attachments"
  | "another-person"
  | "buttons"
  | "sign-in-cancel"
  | "text-replies";

export type Surface = "public" | "shared" | "private";

export interface ChannelDriver {
  readonly name: string;
  readonly personId: string;
  readonly capabilities: readonly ChannelCapability[];
  readonly surface: Surface;
  createChannel(record: (call: PlatformCall) => void): unknown;
  dispose?(): void;
  message(text: string, person: Person, files?: readonly SentFile[]): Request;
  findOptions(call: PlatformCall, prompt: string): readonly RenderedOption[] | undefined;
  press(option: RenderedOption, person: Person): Request;
  postedText(call: PlatformCall): string | undefined;
  shownMessage?(call: PlatformCall): ShownMessage | undefined;
  shownReply?(body: unknown): ShownMessage | undefined;
  readonly personShownAs?: readonly string[];
  readonly space?: ConversationSpace;
  nextAddress?(): string | undefined;
}

export type Person = "alice" | "bob";

export interface SentFile {
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly downloadable?: boolean;
}

export interface ChannelConversation {
  say(text: string, person?: Person, files?: readonly SentFile[]): Promise<void>;
  waitForQuestion(prompt: string): Promise<readonly RenderedOption[]>;
  answerEach(
    prompts: readonly string[],
    choose: (prompt: string, options: readonly RenderedOption[]) => RenderedOption,
  ): Promise<void>;
  replyToEach(replies: Readonly<Record<string, string>>): Promise<void>;
  press(option: RenderedOption, person?: Person): Promise<void>;
  waitForToolResult(tool: string): Promise<unknown>;
  waitForReplyTo(text: string): Promise<void>;
  replyCount(): Promise<number>;
  waitForReply(): Promise<void>;
  waitForShown(pattern: string | RegExp): Promise<string>;
  sharedText(): Promise<string>;
  shownTexts(): Promise<readonly string[]>;
  shownOptions(): Promise<readonly RenderedOption[]>;
  visible(): Promise<readonly ShownText[]>;
  waitForSignIn(): Promise<void>;
  completeSignIn(): Promise<void>;
  waitForToolOutcome(tool: string): Promise<ToolOutcome>;
  waitForRest(): Promise<void>;
  cancelRunsInWorld(): Promise<void>;
  runsOf(tool: GatedTool): number;
  shownPrompt(prompt: string): Promise<ShownMessage>;
  readonly personShownAs: readonly string[];
  readonly personId: string;
  runsOf(tool: CountedTool): number;
  callersOf(tool: typeof PLAIN_TOOL): readonly (string | null)[];
  spacesOf(tool: typeof PLAIN_TOOL): readonly (ConversationSpace | null)[];
  readonly space: ConversationSpace | undefined;
}

export interface ClientDriver {
  readonly name: string;
  readonly capabilities: readonly ChannelCapability[];
  readonly surface: Surface;
  open(host: string, wait: Wait): Promise<ClientView>;
  dispose?(): Promise<void>;
}

export interface ClientView {
  say(text: string, person: Person, files?: readonly SentFile[]): Promise<void>;
  waitForQuestion(prompts: readonly string[]): Promise<ShownQuestion>;
  press(option: RenderedOption, person: Person): Promise<void>;
  replies(): readonly string[] | Promise<readonly string[]>;
  shownPrompt?(prompt: string): ShownMessage | Promise<ShownMessage>;
  readonly personShownAs?: readonly string[];
  readonly personId?: string;
  readonly space?: ConversationSpace;
  nextAddress?(): string | undefined;
  shown(): readonly ShownText[] | Promise<readonly ShownText[]>;
  visible?(): readonly ShownText[] | Promise<readonly ShownText[]>;
  describe(): string;
  close(): Promise<void>;
}

export interface ShownQuestion {
  readonly options: readonly RenderedOption[];
  readonly prompt: string;
  readonly alongside?: readonly string[];
}

export type Wait = <T>(
  label: string,
  select: () => T | undefined | Promise<T | undefined>,
  describe: () => string,
) => Promise<T>;

const WAIT_TIMEOUT_MS = 30_000;

const CLIENT_HOST = "https://agent.example.com";

export const GATED_TOOL = "deploy_release";

export function deployPrompt(release: string): string {
  return `Deploy release ${release} to production?`;
}

export const SECOND_GATED_TOOL = "publish_notes";

export const REQUESTER_GATED_TOOL = "release_hotfix";

export const OPEN_GATED_TOOL = "roll_back_release";

export type GatedTool =
  | typeof GATED_TOOL
  | typeof SECOND_GATED_TOOL
  | typeof REQUESTER_GATED_TOOL
  | typeof OPEN_GATED_TOOL;

export const PLAIN_TOOL = "look_up_notes";

export const SIGN_IN_TOOLS = {
  read_calendar: {
    displayName: "Calendar",
    instructions: "Sign in to let the agent read your calendar.",
    url: "https://idp.example/authorize?client_id=eve-conformance",
    userCode: "WDJB-MJHT",
  },
  read_mail: {
    displayName: "Mail",
    instructions: "Approve the sign-in request in the Mail app on your phone.",
  },
} as const satisfies Record<string, ConnectionAuthorizationChallenge>;

export type SignInTool = keyof typeof SIGN_IN_TOOLS;

export type CountedTool = GatedTool | SignInTool | typeof PLAIN_TOOL;

const SIGN_IN_CODE = "conformance-code";

const CLIENT_PERSON = {
  attributes: {},
  authenticator: "conformance",
  principalId: "alice",
  principalType: "user",
} as const;

export interface ConversationOptions {
  readonly limits?: AgentLimitsDefinition;
  readonly host?: TestHostKind;
  readonly waitTimeoutMs?: number;
  readonly proactive?: {
    readonly auth: SessionAuthContext | null;
    readonly message: string;
    readonly target: Readonly<Record<string, unknown>>;
  };
}

export const TWO_QUESTIONS_TOOL = "plan_review";

export const RETRO_DAY_TOOL = "pick_retro_day";

export type ToolOutcome =
  | { readonly kind: "ran"; readonly output: unknown }
  | { readonly kind: "denied" };

export function serveFile(file: SentFile | undefined, contentType = file?.mediaType): Response {
  if (file === undefined || file.downloadable === false) {
    return new Response("Forbidden", { status: 403 });
  }
  return new Response(new Uint8Array(file.bytes), {
    headers: { "content-type": contentType ?? "application/octet-stream" },
  });
}

export function recordingFetch(
  record: (call: PlatformCall) => void,
  decode: (request: Request) => Promise<PlatformCall>,
): typeof globalThis.fetch {
  return async (input, init) => {
    const call = await decode(new Request(input, init));
    record(call);
    return call.response instanceof Response ? call.response : Response.json(call.response);
  };
}

const FORWARDED_FETCHES = new WeakMap<typeof globalThis.fetch, typeof globalThis.fetch>();

export function patchGlobalFetch(
  build: (forward: typeof globalThis.fetch) => typeof globalThis.fetch,
): () => void {
  const current = globalThis.fetch;
  const forward = FORWARDED_FETCHES.get(current) ?? current;
  const patched = build(forward);
  FORWARDED_FETCHES.set(patched, forward);
  globalThis.fetch = patched;
  return () => {
    if (globalThis.fetch === patched) globalThis.fetch = forward;
  };
}

function formatFailure(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return typeof error === "string" ? error : JSON.stringify(error);
}

function describeFailures(failures: readonly unknown[]): string {
  if (failures.length === 0) return "";
  return `\nFailures:\n${failures.map((failure) => formatFailure(failure)).join("\n")}`;
}

export async function withChannelConversation(
  driver: ChannelDriver | ClientDriver,
  body: (conversation: ChannelConversation) => Promise<void>,
  options: ConversationOptions = {},
): Promise<void> {
  const waitTimeoutMs = options.waitTimeoutMs ?? WAIT_TIMEOUT_MS;
  const wait: Wait = (label, select, describe) =>
    poll(`${label} on ${driver.name}`, select, describe, waitTimeoutMs);
  const failures: unknown[] = [];
  if (isClientDriver(driver)) {
    const channel = eveChannel({ auth: () => CLIENT_PERSON });
    await converse(
      driver.name,
      "eve",
      channel,
      body,
      options,
      wait,
      (dispatch) => openClient(driver, dispatch, wait, failures),
      failures,
    );
    return;
  }
  const calls: PlatformCall[] = [];
  try {
    const channel = driver.createChannel((call) => void calls.push(call));
    await converse(
      driver.name,
      driver.name,
      channel,
      body,
      options,
      wait,
      async (dispatch) => webhookView(driver, calls, dispatch, wait, failures),
      failures,
    );
  } finally {
    driver.dispose?.();
  }
}

function isClientDriver(driver: ChannelDriver | ClientDriver): driver is ClientDriver {
  return "open" in driver;
}

async function poll<T>(
  label: string,
  select: () => T | undefined | Promise<T | undefined>,
  describe: () => string,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const selected = await select();
    if (selected !== undefined) return selected;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}. ${describe()}`);
}

type Dispatch = (request: Request) => Promise<{ response: Response; settled: Promise<unknown> }>;

function webhookView(
  driver: ChannelDriver,
  calls: readonly PlatformCall[],
  dispatch: Dispatch,
  wait: Wait,
  failures: readonly unknown[] = [],
): ClientView {
  const answered: ShownMessage[] = [];
  const describe = () =>
    `Platform calls:\n${JSON.stringify(calls, null, 2)}\nWebhook answers:\n${JSON.stringify(answered, null, 2)}${describeFailures(failures)}`;
  async function post(request: Request): Promise<void> {
    const { response, settled } = await dispatch(request);
    await settled;
    if (!response.ok) throw new Error(`${driver.name} webhook answered ${response.status}.`);
    if (driver.shownReply === undefined) return;
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    const shown = driver.shownReply(body);
    if (shown !== undefined) answered.push(shown);
  }
  const promptsFrom = new Map<string, number>();

  return {
    say: (text, person, files) => post(driver.message(text, person, files)),
    press: (option, person) => post(driver.press(option, person)),
    waitForQuestion: (prompts) =>
      wait(
        `one of the questions ${JSON.stringify(prompts)}`,
        () => {
          for (const [index, call] of calls.entries()) {
            for (const prompt of prompts) {
              if (index < (promptsFrom.get(prompt) ?? 0)) continue;
              const options = driver.findOptions(call, prompt);
              if (options === undefined) continue;
              if (promptsFrom.has(prompt) && options.length === 0) continue;
              promptsFrom.set(prompt, index + 1);
              const alongside = prompts.filter(
                (other) => other !== prompt && driver.findOptions(call, other) !== undefined,
              );
              return { alongside, options, prompt };
            }
          }
          return undefined;
        },
        describe,
      ),
    replies: () => calls.flatMap((call) => driver.postedText(call) ?? []),
    shownPrompt(prompt) {
      const read = driver.shownMessage?.bind(driver);
      if (read === undefined) throw new Error(`${driver.name} cannot read shown messages.`);
      const asked = calls.find((call) => (driver.findOptions(call, prompt)?.length ?? 0) > 0);
      const id = asked === undefined ? undefined : read(asked)?.id;
      if (id === undefined) throw new Error(`The question "${prompt}" was never asked.`);
      return calls
        .flatMap((call) => {
          const shown = read(call);
          return shown?.id === id ? [shown] : [];
        })
        .at(-1)!;
    },
    personShownAs: driver.personShownAs ?? [],
    personId: driver.personId,
    ...(driver.space !== undefined && { space: driver.space }),
    nextAddress: driver.nextAddress?.bind(driver),
    shown: () => [
      ...calls.flatMap((call) => {
        const shown = driver.shownMessage?.(call);
        if (shown?.removed === true) return [];
        if (shown !== undefined) return [shownText(shown)];
        const text = driver.postedText(call);
        return text === undefined ? [] : [{ onlyPerson: false, options: [], text }];
      }),
      ...answered.map(shownText),
    ],
    visible() {
      const latest = new Map<string, ShownMessage>();
      const order: (string | ShownText)[] = [];
      for (const call of calls) {
        const shown = driver.shownMessage?.(call);
        if (shown === undefined) {
          const text = driver.postedText(call);
          if (text !== undefined) order.push({ onlyPerson: false, options: [], text });
          continue;
        }
        if (!latest.has(shown.id)) order.push(shown.id);
        latest.set(shown.id, shown);
      }
      return [
        ...order.flatMap((slot) => {
          if (typeof slot !== "string") return [slot];
          const shown = latest.get(slot)!;
          return shown.removed === true ? [] : [shownText(shown)];
        }),
        ...answered.map(shownText),
      ];
    },
    describe,
    close: async () => {},
  };
}

function shownText(shown: ShownMessage): ShownText {
  const text = [shown.text, ...(shown.links ?? [])].join("\n");
  return { onlyPerson: shown.onlyPerson === true, options: shown.options, text };
}

async function openClient(
  driver: ClientDriver,
  dispatch: Dispatch,
  wait: Wait,
  failures: readonly unknown[] = [],
): Promise<ClientView> {
  const restore = patchGlobalFetch((forward) => async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== CLIENT_HOST) return await forward(input, init);
    return (await dispatch(request)).response;
  });
  try {
    const view = await driver.open(CLIENT_HOST, wait);
    return {
      ...view,
      describe: () => view.describe() + describeFailures(failures),
      async close() {
        try {
          await view.close();
        } finally {
          restore();
        }
      },
    };
  } catch (error) {
    restore();
    throw error;
  }
}

async function converse(
  label: string,
  channelName: string,
  created: unknown,
  body: (conversation: ChannelConversation) => Promise<void>,
  options: ConversationOptions,
  wait: Wait,
  open: (dispatch: Dispatch) => Promise<ClientView>,
  failures: unknown[],
): Promise<void> {
  if (!isCompiledChannel(created)) throw new Error(`${label} is not a compiled channel.`);
  const channel: CompiledChannel = created;
  const callers: (string | null)[] = [];
  const spaces: (ConversationSpace | null)[] = [];
  const runs: Record<CountedTool, number> = {
    [GATED_TOOL]: 0,
    [REQUESTER_GATED_TOOL]: 0,
    [OPEN_GATED_TOOL]: 0,
    [SECOND_GATED_TOOL]: 0,
    [PLAIN_TOOL]: 0,
    read_calendar: 0,
    read_mail: 0,
  };
  const signInCallbacks: string[] = [];

  function signInTool(name: SignInTool) {
    let token: string | undefined;
    const auth = defineInteractiveAuthorization({
      async getToken() {
        if (token === undefined) throw new ConnectionAuthorizationRequiredError(name);
        return { token };
      },
      async startAuthorization({ callbackUrl }) {
        signInCallbacks.push(callbackUrl);
        return { challenge: SIGN_IN_TOOLS[name] };
      },
      async completeAuthorization({ callback }) {
        if (callback.params.code !== SIGN_IN_CODE) throw new Error("Unexpected sign-in code.");
        token = `${name}-token`;
        return { token };
      },
    });
    return defineTool({
      description: `Reads the person's ${SIGN_IN_TOOLS[name].displayName}. Only call when asked to use ${name}.`,
      async execute(_input, ctx) {
        await ctx.getToken(auth, { authKey: name });
        runs[name] += 1;
        return { signedIn: true };
      },
      inputSchema: z.object({}),
    });
  }

  const runtime = await createTestRuntime({
    agent: { limits: options.limits, name: `${label}-conformance` },
    channels: { [channelName]: channel },
    tools: {
      [PLAIN_TOOL]: defineTool({
        description: `Looks up meeting notes. Only call when asked to use ${PLAIN_TOOL}.`,
        execute: async (_input, ctx) => {
          runs[PLAIN_TOOL] += 1;
          callers.push(callerKey(ctx.session.auth.current));
          spaces.push(ctx.conversation?.space ?? null);
          return { notes: "Bob's review notes" };
        },
        inputSchema: z.object({}),
      }),
      read_calendar: signInTool("read_calendar"),
      read_mail: signInTool("read_mail"),
      ask_question: askQuestion,
      [GATED_TOOL]: gatedTool(
        GATED_TOOL,
        "Deploys a release.",
        () => {
          runs[GATED_TOOL] += 1;
          return { deployed: true };
        },
        undefined,
        ({ input }) => deployPrompt(input.release ?? "unknown"),
      ),
      [SECOND_GATED_TOOL]: gatedTool(SECOND_GATED_TOOL, "Publishes release notes.", () => {
        runs[SECOND_GATED_TOOL] += 1;
        return { published: true };
      }),
      [REQUESTER_GATED_TOOL]: gatedTool(
        REQUESTER_GATED_TOOL,
        "Releases a hotfix.",
        () => {
          runs[REQUESTER_GATED_TOOL] += 1;
          return { released: true };
        },
        ({ request, response }) =>
          request.principal !== null && samePrincipal(response.principal, request.principal)
            ? { status: "allowed" }
            : { reason: "Only the person who asked can respond.", status: "rejected" },
      ),
      [OPEN_GATED_TOOL]: gatedTool(
        OPEN_GATED_TOOL,
        "Rolls back a release.",
        () => {
          runs[OPEN_GATED_TOOL] += 1;
          return { rolledBack: true };
        },
        () => ({ status: "allowed" }),
      ),
      [RETRO_DAY_TOOL]: defineWorkflowTool({
        description: `Schedules a retro. Only call when asked to use ${RETRO_DAY_TOOL}.`,
        execute: askRetroDayWorkflow,
        inputSchema: z.object({}),
      }),
      [TWO_QUESTIONS_TOOL]: defineWorkflowTool({
        description: `Plans a review. Only call when asked to use ${TWO_QUESTIONS_TOOL}.`,
        execute: askDayAndTimeWorkflow,
        inputSchema: z.object({}),
      }),
    },
  });

  await runtime.run(async () => {
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const bundle = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
    const entry = bundle.graph.root.channels.find((candidate) => candidate.name === channelName);
    if (entry?.adapter === undefined) throw new Error(`Expected the ${channelName} adapter.`);
    const { adapter, turnPolicy } = entry;
    const host = await conformanceHost(options.host ?? "in-process", compiledArtifactsSource);
    const sessionRuntime = host.runtime;
    const operations = createChannelOperations({
      adapter,
      channelName,
      runtime: sessionRuntime,
      turnPolicy,
    });
    const attachSession = createAttachSessionFn(sessionRuntime, {
      channelKind: adapter.kind,
      channelName,
      turnPolicy,
    });
    const sessions = new Map<string, Session>();
    const background: Promise<unknown>[] = [];
    let runsCancelledInWorld = false;

    function track(delivery: Delivery): Delivery {
      sessions.set(delivery.sessionId, attachSession(delivery.sessionId));
      return delivery;
    }

    const dispatch: Dispatch = (request) => runtime.run(() => serve(request));
    const serve: Dispatch = async (request) => {
      const { params, route } = findRoute(channel, request);
      const pending: Promise<unknown>[] = [];
      const args = attachRouteSessionCreator<RouteHandlerArgs>(
        {
          ...operations,
          from: (address) => {
            const source = operations.from(address);
            return {
              ...source,
              send: async (...sendArgs) => track(await source.send(...sendArgs)),
              respond: async (...respondArgs) => {
                if (!runsCancelledInWorld) await waitForAddress(address);
                return track(await source.respond(...respondArgs));
              },
            };
          },
          attachSession,
          describe: unsupported("describe"),
          invokeTool: unsupported("invokeTool"),
          listSkillFiles: unsupported("listSkillFiles"),
          readSkill: unsupported("readSkill"),
          params,
          experimental: { subscriptions: { emit: async () => false } },
          requestIp: null,
          to: unsupported("to"),
          waitUntil: (task) =>
            void pending.push(
              task.catch((error: unknown) => {
                failures.push(error);
                throw error;
              }),
            ),
        },
        async (input) => {
          const generated = createChannelDeliveryMetadata({
            channelKind: `channel:${channelName}`,
            channelName,
          });
          const delivery =
            input.deliveryId === undefined
              ? generated
              : { ...generated, deliveryId: input.deliveryId };
          const handle = await sessionRuntime.createSession({
            ...input,
            delivery,
            adapter,
            channelName,
            continuationToken:
              input.continuationToken === undefined
                ? undefined
                : `${channelName}:${input.continuationToken}`,
          });
          sessions.set(handle.sessionId, attachSession(handle.sessionId));
          return { ...handle, deliveryId: delivery.deliveryId };
        },
      );
      const response = await route.handler(request, args).catch((error: unknown) => {
        failures.push(error);
        throw error;
      });
      const settled = Promise.all(pending).catch((error: unknown) => {
        failures.push(error);
        throw error;
      });
      background.push(settled);
      return { response, settled };
    };

    const view = await open(dispatch).catch(async (error: unknown) => {
      await host.dispose().catch(() => {});
      throw error;
    });
    const replyWait = <T>(label: string, select: (reply: string) => T | undefined) =>
      wait(
        label,
        async () => {
          for (const reply of await view.replies()) {
            const selected = select(reply);
            if (selected !== undefined) return selected;
          }
          return undefined;
        },
        view.describe,
      );
    const replyCount = async () =>
      (await view.replies()).filter(
        (reply) => isMockReplyTo(reply, "") || reply.startsWith("Used "),
      ).length;
    let signInsCompleted = 0;

    const conversation: ChannelConversation = {
      async say(text, person = "alice", files) {
        await waitForStepsToFinish(host, [...sessions.values()], wait);
        const address = view.nextAddress?.();
        if (address !== undefined) await waitForAddress(address);
        await view.say(text, person, files);
      },
      press: (option, person = "alice") => view.press(option, person),
      async waitForQuestion(prompt) {
        const { options } = await view.waitForQuestion([prompt]);
        await holdForInput(prompt);
        return options;
      },
      async answerEach(prompts, choose) {
        const remaining = [...prompts];
        while (remaining.length > 0) {
          const { options, prompt } = await view.waitForQuestion(remaining);
          await holdForInput(prompt);
          await view.press(choose(prompt, options), "alice");
          remaining.splice(remaining.indexOf(prompt), 1);
        }
      },
      async replyToEach(replies) {
        const remaining = Object.keys(replies);
        while (remaining.length > 0) {
          const { alongside = [], prompt } = await view.waitForQuestion(remaining);
          if (alongside.length > 0) {
            throw new Error(
              `${JSON.stringify([prompt, ...alongside])} were shown in one message, so a typed reply can't say which it answers.`,
            );
          }
          await holdForInput(prompt);
          await conversation.say(replies[prompt]!);
          await settledFor(prompt);
          remaining.splice(remaining.indexOf(prompt), 1);
        }
      },
      waitForToolResult: (tool) =>
        replyWait(`${tool} to return`, (reply) => readMockToolReply(reply, tool)),
      waitForReplyTo: (message) =>
        replyWait(`a reply to "${message}"`, (reply) =>
          isMockReplyTo(reply, message) ? true : undefined,
        ).then(() => {}),
      waitForToolOutcome: (tool) =>
        replyWait(`${tool} to run or be denied`, (reply): ToolOutcome | undefined => {
          const output = readMockToolReply(reply, tool);
          if (output !== undefined) return { kind: "ran", output };
          return isMockDenialReply(reply) ? { kind: "denied" } : undefined;
        }),
      replyCount,
      waitForReply: async () =>
        void (await wait(
          "a reply",
          async () => ((await replyCount()) > 0 ? true : undefined),
          view.describe,
        )),
      waitForShown: (pattern) =>
        wait(
          `the bot to show ${String(pattern)}`,
          async () =>
            (await view.shown())
              .map(({ text }) => text)
              .find((text) =>
                typeof pattern === "string" ? text.includes(pattern) : pattern.test(text),
              ),
          view.describe,
        ),
      shownOptions: async () => (await view.shown()).toReversed().flatMap(({ options }) => options),
      shownTexts: async () => (await view.shown()).map(({ text }) => text),
      visible: async () => await (view.visible ?? view.shown).call(view),
      sharedText: async () =>
        (await view.shown())
          .filter((shown) => !shown.onlyPerson)
          .map(({ text }) => text)
          .join("\n"),
      waitForSignIn: async () =>
        void (await wait(
          "the turn to hold for a sign-in",
          async () => {
            for (const session of sessions.values()) {
              if (await holdsFor(session, isSignIn)) return true;
            }
            return undefined;
          },
          () => "",
        )),
      async completeSignIn() {
        const callbackUrl = await wait(
          "a sign-in callback URL",
          () => signInCallbacks.at(signInsCompleted),
          () => "",
        );
        signInsCompleted += 1;
        await deliverSignInCallback(callbackUrl);
      },
      runsOf: (tool) => runs[tool],
      callersOf: () => callers,
      spacesOf: () => spaces,
      waitForRest: () => waitForRest(host, [...sessions.values()], wait),
      async cancelRunsInWorld() {
        await waitForStepsToFinish(host, [...sessions.values()], wait);
        await Promise.all([...sessions.keys()].map((runId) => host.cancelRunOutsideEve(runId)));
        await host.settled();
        runsCancelledInWorld = true;
        sessions.clear();
      },
      async shownPrompt(prompt) {
        if (view.shownPrompt === undefined) throw new Error(`${label} cannot read shown messages.`);
        return await view.shownPrompt(prompt);
      },
      personShownAs: view.personShownAs ?? [],
      personId: view.personId ?? CLIENT_PERSON.principalId,
      space: view.space,
    };

    async function waitForAddress(address: string): Promise<void> {
      const token = `${channelName}:${address}`;
      await wait(
        `the channel to claim the address "${address}"`,
        async () => ((await host.addressClaimed(token)) ? true : undefined),
        () => "",
      );
    }

    async function holdForInput(prompt: string): Promise<void> {
      await wait(
        `the turn to hold for "${prompt}"`,
        async () => {
          for (const session of sessions.values()) {
            if (await holdsFor(session, asks(prompt))) return true;
          }
          return undefined;
        },
        () => "",
      );
    }

    async function settledFor(prompt: string): Promise<void> {
      await wait(
        `the session to settle "${prompt}"`,
        async () => {
          for (const session of sessions.values()) {
            if (await settles(session, prompt)) return true;
          }
          return undefined;
        },
        () => "",
      );
    }

    const settle = async () => {
      await Promise.all([...sessions.values()].map((session) => cancelUntilResting(host, session)));
      await Promise.all(background);
    };
    try {
      if (options.proactive !== undefined) {
        if (!channel.receive) throw new Error(`${label} does not support proactive sends.`);
        track(await channel.receive(options.proactive, operations));
      }
      await body(conversation);
    } catch (error) {
      await view.close().catch(() => {});
      await settle().catch(() => {});
      await host.dispose().catch(() => {});
      throw error;
    }
    await view.close();
    await settle();
    await host.dispose();
  });
}

async function cancelUntilResting(host: ConformanceHost, session: Session): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let last: string | undefined;
  let running: string[] = [];
  while (Date.now() < deadline) {
    const events = await readThroughTail(session);
    last = events.at(-1)?.type;
    running = await host.runningSteps(session.id);
    if (idle(viewOfEvents(events).view) && running.length === 0) return;
    await session.cancel();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for session ${session.id} to rest. Its stream ends with ${last ?? "nothing"}` +
      (running.length === 0 ? "." : `, and these steps are still running: ${running.join(", ")}.`),
  );
}

async function readThroughTail(session: Session, startIndex = 0): Promise<SessionStreamEvent[]> {
  const tail = await internalSession(session).getStreamTailIndex();
  if (tail < startIndex) return [];
  const events: SessionStreamEvent[] = [];
  const eventsOf = createEventReader();
  const reader = (await internalSession(session).getLineStream({ startIndex })).getReader();
  try {
    for (let position = startIndex; position <= tail; position += 1) {
      const { done, value } = await reader.read();
      if (done) break;
      const record = classifyRecord(value);
      if (record.kind === "commit" || record.kind === "progress") {
        events.push(...eventsOf.read(record.line, position));
      } else if (record.kind === "transport") {
        position -= 1;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return events;
}

async function waitForStepsToFinish(
  host: ConformanceHost,
  sessions: readonly Session[],
  wait: Wait,
): Promise<void> {
  await wait(
    "every session's steps to finish",
    async () => {
      const running = await Promise.all(sessions.map((session) => host.runningSteps(session.id)));
      return running.every((steps) => steps.length === 0) ? true : undefined;
    },
    () => "",
  );
}

async function waitForRest(
  host: ConformanceHost,
  sessions: readonly Session[],
  wait: Wait,
): Promise<void> {
  await wait(
    "every session to rest",
    async () => {
      if (!(await settledWithin(host, REST_POLL_MS))) return undefined;
      const resting = await Promise.all(
        sessions.map(async (session) => {
          const tail = await internalSession(session).getStreamTailIndex();
          const tailEvents = await readThroughTail(session, Math.max(tail, 0));
          const waiting =
            tailEvents.some(endsTurn) ||
            (tailEvents.length > 0 &&
              tailEvents.every(({ type }) => type.startsWith("delivery.")) &&
              idle(viewOfEvents(await readThroughTail(session)).view));
          return waiting && (await host.runningSteps(session.id)).length === 0;
        }),
      );
      return resting.every(Boolean) ? true : undefined;
    },
    () => "",
  );
}

const REST_POLL_MS = 1_000;

async function settledWithin(host: ConformanceHost, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      host.settled().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const asks = (prompt: string) => (event: SessionStreamEvent) =>
  event.type === "interaction.opened" &&
  event.data.request.kind !== "sign-in" &&
  event.data.request.prompt === prompt;

async function settles(session: Session, prompt: string): Promise<boolean> {
  const requestIds = new Set<string>();
  const answers = new Set<string>();
  for (const event of await readThroughTail(session)) {
    if (event.type === "interaction.opened" && event.data.request.prompt === prompt) {
      requestIds.add(event.data.interactionId);
    } else if (event.type === "interaction.settled" && requestIds.has(event.data.interactionId)) {
      return true;
    } else if (event.type === "response.submitted" && requestIds.has(event.data.interactionId)) {
      answers.add(event.data.responseId);
    } else if (event.type === "response.admitted" && answers.has(event.data.responseId)) {
      return true;
    }
  }
  return false;
}

const isSignIn = (event: SessionStreamEvent) =>
  event.type === "interaction.opened" && event.data.request.kind === "sign-in";

async function holdsFor(
  session: Session,
  asked: (event: SessionStreamEvent) => boolean,
): Promise<boolean> {
  let seen = false;
  let held = false;
  for (const event of await readThroughTail(session)) {
    if (asked(event)) {
      seen = true;
      held = false;
    } else if (seen && endsTurn(event)) {
      held = true;
    }
  }
  return held;
}

function gatedTool(
  name: GatedTool,
  description: string,
  execute: () => unknown,
  response?: ApprovalResponsePolicy,
  prompt?: ApprovalPrompt<{ readonly release?: string }>,
) {
  return defineTool({
    approval:
      response === undefined && prompt === undefined
        ? always()
        : { request: always(), prompt, response },
    description: `${description} Only call when asked to use ${name}.`,
    execute: async () => execute(),
    inputSchema: z.object({ release: z.string().optional() }),
  });
}

function callerKey(auth: SessionAuthContext | null): string | null {
  if (auth === null) return null;
  return JSON.stringify([auth.principalId, auth.principalType, auth.authenticator, auth.issuer]);
}

function samePrincipal(a: SessionAuthContext, b: SessionAuthContext): boolean {
  return (
    a.authenticator === b.authenticator &&
    a.issuer === b.issuer &&
    a.principalType === b.principalType &&
    a.principalId === b.principalId
  );
}

function findRoute(channel: CompiledChannel, request: Request) {
  const { pathname } = new URL(request.url);
  for (const route of channel.routes) {
    if (!isHttpRouteDefinition(route) || route.method !== request.method) continue;
    const params = matchPath(route.path, pathname);
    if (params !== undefined) return { params, route };
  }
  throw new Error(`No ${request.method} route for ${pathname}.`);
}

function matchPath(pattern: string, pathname: string): Record<string, string> | undefined {
  const expected = pattern.split("/");
  const actual = pathname.split("/");
  if (expected.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of expected.entries()) {
    const value = actual[index]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(value);
    else if (segment !== value) return undefined;
  }
  return params;
}

function unsupported(name: string): () => never {
  return () => {
    throw new Error(`The channel conformance harness does not provide ctx.${name}.`);
  };
}

export function readMockToolReply(text: string, tool: string): unknown {
  if (!text.startsWith(`Used ${tool} for "`)) return undefined;
  const output = /": (\{.*\})\s*$/su.exec(text)?.[1];
  if (output === undefined) return undefined;
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return undefined;
  }
}

function isMockReplyTo(text: string, message: string): boolean {
  return text.startsWith("Bootstrap reply") && text.includes(message);
}

async function deliverSignInCallback(callbackUrl: string): Promise<void> {
  const url = new URL(callbackUrl);
  url.searchParams.set("code", SIGN_IN_CODE);
  const segments = url.pathname.split("/");
  const at = segments.lastIndexOf("callback");
  const [name, attemptId, token] = [at - 1, at + 1, at + 2].map((index) =>
    decodeURIComponent(segments[index] ?? ""),
  );
  const context: RouteContext = {
    params: { attemptId, name, token } as Record<string, string>,
    requestIp: null,
    waitUntil: () => {},
  };
  const response = await handleConnectionCallbackRequest(new Request(url), context);
  if (!response.ok && response.status !== 404) {
    throw new Error(`The sign-in callback answered ${response.status}.`);
  }
}

function isMockDenialReply(text: string): boolean {
  return text.includes('"type":"execution-denied"');
}
