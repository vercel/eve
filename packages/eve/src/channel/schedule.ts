import { createHash, randomUUID } from "node:crypto";
import { scheduleDisplayName } from "#runtime/schedules/record.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { SCHEDULE_APP_AUTH } from "#channel/schedule-auth.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { commandDelivery } from "#channel/session.js";
import type {
  DispatchContinuationInput,
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, OccurrenceIdKey, ScheduleIdKey, ScheduleInstanceKey } from "#context/keys.js";
import { expectFunction } from "#internal/authored-module.js";
import { PermanentScheduleMessageError } from "#internal/schedules/verify-delivery.js";
import type {
  ScheduleDefinition,
  ScheduleHandlerArgs,
  ScheduleRunHandler,
} from "#public/definitions/schedule.js";
import type {
  DynamicSchedulesDefinition,
  DynamicSchedulesRunArgs,
  ScheduleOccurrenceIdentity,
  SchedulePrincipalReference,
} from "#public/schedules/subscription.js";
import {
  parseSchedulePayload,
  validateSchedulePayload,
  type ScheduleCollectionPayload,
} from "#runtime/schedules/payload.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";

export { SCHEDULE_APP_AUTH } from "#channel/schedule-auth.js";
export const SCHEDULE_ADAPTER_KIND = "schedule";
export const SCHEDULE_ADAPTER: ChannelAdapter = { kind: SCHEDULE_ADAPTER_KIND };

interface ScheduleDispatchResult {
  readonly sessions: readonly Delivery[];
  readonly waitUntilTasks: readonly Promise<unknown>[];
}

export class ScheduleDispatcher {
  private readonly runtime: Runtime;
  private readonly channels: readonly ResolvedChannelDefinition[];
  constructor(config: {
    readonly runtime: Runtime;
    readonly channels: readonly ResolvedChannelDefinition[];
  }) {
    ({ runtime: this.runtime, channels: this.channels } = config);
  }

  async trigger(input: {
    readonly scheduleId: string;
    readonly run?: ScheduleRunHandler;
    readonly markdown?: string;
  }): Promise<ScheduleDispatchResult> {
    const scope = new ContextContainer();
    scope.set(ScheduleIdKey, input.scheduleId);
    return await contextStorage.run(scope, async () => {
      const { args, sessions, waitUntilTasks } = this.createHandlerContext();
      if (input.run) await input.run(args);
      else if (input.markdown !== undefined) sessions.push(await this.runMarkdown(input.markdown));
      else {
        throw new Error(
          `Schedule "${input.scheduleId}" has neither "run" nor "markdown" — at least one must be set.`,
        );
      }
      return { sessions, waitUntilTasks };
    });
  }

  async triggerCollection(input: {
    readonly collectionId: string;
    readonly definition: DynamicSchedulesDefinition<any, any, any>;
    readonly payload: ScheduleCollectionPayload<unknown>;
    readonly occurrence: ScheduleOccurrenceIdentity;
    readonly schedule: DynamicSchedulesRunArgs<unknown>["schedule"];
    readonly verifyDelivery?: () => Promise<void>;
  }): Promise<ScheduleDispatchResult> {
    const { envelope } = parseSchedulePayload<unknown>(input.payload, {
      application: input.payload.eve.application,
      collection: input.collectionId,
    });
    const { definition } = input;
    const occurrence = {
      ...input.occurrence,
      displayName: scheduleDisplayName(input.occurrence.name),
    };
    const payload =
      definition.preparePayload === undefined
        ? await validateSchedulePayload(definition.inputSchema, envelope.payload)
        : envelope.payload;
    await input.verifyDelivery?.();
    const auth = resolveCreatorAuth(
      await definition.auth({
        principal: envelope.principal,
        payload,
        occurrence,
        schedule: input.schedule,
      }),
      envelope.principal,
    );
    const scope = new ContextContainer();
    scope.set(ScheduleIdKey, input.collectionId);
    scope.set(AuthKey, auth);
    scope.set(OccurrenceIdKey, occurrence.executionId);
    scope.set(ScheduleInstanceKey, occurrence.name);

    const repeats = new Map<unknown, Map<string, number>>();
    const occurrenceKey = (channel: unknown, target: unknown, message: MessageContent): string => {
      const digest = messageDigest(message);
      const sent = repeats.get(channel) ?? new Map<string, number>();
      repeats.set(channel, sent);
      const slot = JSON.stringify([target, digest]);
      const repeat = sent.get(slot) ?? 0;
      sent.set(slot, repeat + 1);
      return `eve-occurrence:${sha256Json([occurrence.executionId, digest, repeat])}`;
    };

    return await contextStorage.run(scope, async () => {
      const runtime: Runtime = {
        ...this.runtime,
        resolveContinuation: async () => undefined,
        dispatchContinuation: async <TCommand extends SessionCommand>(
          delivery: DispatchContinuationInput<TCommand>,
        ) => {
          if (delivery.command.kind !== "send") {
            throw new Error("Scheduled channel receive can only start a fresh session.");
          }
          return { status: "session_not_active" } as SessionCommandResult<TCommand>;
        },
        createSession: async (run: RunInput) =>
          await this.runtime.createSession({
            ...run,
            auth,
            initiatorAuth: auth,
            capabilities: { requestInput: false },
            continuationToken: `${run.channelName ? `${run.channelName}:` : ""}eve-scheduled-send:${
              run.idempotencyKey === undefined
                ? randomUUID()
                : sha256Json([occurrence.scheduleId, run.continuationToken, run.idempotencyKey])
            }`,
            continuationConflictCommand:
              run.idempotencyKey === undefined ? undefined : run.continuationConflictCommand,
          }),
      };
      const { args, sessions, waitUntilTasks } = this.createHandlerContext(runtime);
      await definition.run({
        payload,
        occurrence,
        auth,
        schedule: input.schedule,
        to: (channel, target) => ({
          send: (message, options) =>
            args.to(channel, target).send(message, {
              ...options,
              idempotencyKey: options?.idempotencyKey ?? occurrenceKey(channel, target, message),
              auth,
            }),
        }),
        waitUntil: args.waitUntil,
      });
      await Promise.all(waitUntilTasks);
      return { sessions, waitUntilTasks };
    });
  }

  private createHandlerContext(runtime = this.runtime): {
    args: ScheduleHandlerArgs;
    sessions: Delivery[];
    waitUntilTasks: Promise<unknown>[];
  } {
    const sessions: Delivery[] = [];
    const waitUntilTasks: Promise<unknown>[] = [];
    const toChannel = createCrossChannelToFn(runtime, toCrossChannelTargets(this.channels), {
      acceptedDeploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || undefined,
    });
    return {
      args: {
        appAuth: SCHEDULE_APP_AUTH,
        to(channel, target) {
          const destination = toChannel(channel, target);
          return {
            async send(message, options) {
              const session = await destination.send(message, options);
              sessions.push(session);
              return session;
            },
          };
        },
        waitUntil: (task) => {
          waitUntilTasks.push(task);
        },
      },
      sessions,
      waitUntilTasks,
    };
  }

  private async runMarkdown(markdown: string): Promise<Delivery> {
    const delivery = createChannelDeliveryMetadata({
      channelKind: "schedule",
      channelName: "schedule",
    });
    const handle = await this.runtime.createSession({
      delivery,
      adapter: SCHEDULE_ADAPTER,
      auth: SCHEDULE_APP_AUTH,
      input: { message: markdown },
    });
    return commandDelivery(
      this.runtime,
      { status: "accepted", sessionId: handle.sessionId },
      delivery.deliveryId,
    );
  }
}

const sha256Json = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function messageDigest(message: MessageContent): string {
  const hash = createHash("sha256");
  const field = (value: string | Uint8Array) => {
    hash.update(`${typeof value === "string" ? Buffer.byteLength(value) : value.byteLength}:`);
    hash.update(value);
  };
  const parts = typeof message === "string" ? [{ type: "text", text: message } as const] : message;
  for (const part of parts) {
    field(part.type);
    if (part.type === "text") {
      field(part.text);
      continue;
    }
    field(part.mediaType);
    field(part.filename ?? "");
    const { data } = part;
    const [kind, raw]: [string, string | Uint8Array] =
      typeof data === "string"
        ? ["encoded", data]
        : data instanceof URL
          ? ["url", data.href]
          : ["bytes", data instanceof ArrayBuffer ? new Uint8Array(data) : data];
    field(kind);
    field(raw);
  }
  return hash.digest("hex");
}

function resolveCreatorAuth(
  resolved: Awaited<ReturnType<DynamicSchedulesDefinition["auth"]>>,
  principal: SchedulePrincipalReference,
): SessionAuthContext {
  if (resolved === null) {
    throw new PermanentScheduleMessageError(
      'Scheduled execution is no longer authorized: "auth" returned null for the schedule creator.',
    );
  }
  if (typeof resolved === "object" && "principalId" in resolved) {
    if (
      resolved.principalId !== principal.principalId ||
      resolved.principalType !== principal.type ||
      resolved.authenticator !== principal.authenticator ||
      resolved.issuer !== principal.issuer ||
      resolved.subject !== principal.subject
    ) {
      throw new PermanentScheduleMessageError(
        "Scheduled execution auth must resolve the schedule creator.",
      );
    }
    return resolved;
  }
  const attributes = (resolved as { readonly attributes?: unknown } | undefined)?.attributes;
  if (typeof attributes !== "object" || attributes === null) {
    throw new PermanentScheduleMessageError(
      'Scheduled execution "auth" must return { attributes }, a SessionAuthContext for the schedule creator, or null.',
    );
  }
  return {
    attributes: attributes as SessionAuthContext["attributes"],
    authenticator: principal.authenticator,
    principalId: principal.principalId,
    principalType: principal.type,
    ...(principal.issuer !== undefined && { issuer: principal.issuer }),
    ...(principal.subject !== undefined && { subject: principal.subject }),
  };
}

export function expectScheduleRun(
  value: unknown,
  logicalPath: string,
  exportName: string | undefined,
): ScheduleRunHandler {
  const definition = value as ScheduleDefinition;
  if (definition === null || typeof definition !== "object") {
    throw new Error(
      `Schedule export "${exportName ?? "default"}" from "${logicalPath}" must be an object.`,
    );
  }
  return expectFunction(
    definition.run,
    `Expected the schedule export "${exportName ?? "default"}" from "${logicalPath}" to export a \`run\` handler function.`,
  ) as ScheduleRunHandler;
}
