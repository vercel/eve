import { createHash, randomUUID } from "node:crypto";
import { scheduleDisplayName } from "#runtime/schedules/record.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { SCHEDULE_APP_AUTH } from "#channel/schedule-auth.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { commandDelivery } from "#channel/delivery.js";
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
import { createLogger, logError } from "#internal/logging.js";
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

const log = createLogger("schedule.dispatch");

export const SCHEDULE_ADAPTER_KIND = "schedule";

export const SCHEDULE_ADAPTER: ChannelAdapter = {
  kind: SCHEDULE_ADAPTER_KIND,
};
export interface ScheduleDispatchInput {
  readonly scheduleId: string;
  readonly run?: ScheduleRunHandler;
  readonly markdown?: string;
}
export interface ScheduleDispatchResult {
  readonly sessions: readonly Delivery[];
}
export interface ScheduleCollectionDispatchInput {
  readonly collectionId: string;
  readonly definition: DynamicSchedulesDefinition<any, any, any>;
  readonly payload: ScheduleCollectionPayload<unknown>;
  readonly occurrence: ScheduleOccurrenceIdentity;
  readonly schedule: DynamicSchedulesRunArgs<unknown>["schedule"];
  readonly verifyDelivery?: () => Promise<void>;
}

export class ScheduleDispatcher {
  private readonly runtime: Runtime;
  private readonly channels: readonly ResolvedChannelDefinition[];
  constructor(config: {
    readonly runtime: Runtime;
    readonly channels: readonly ResolvedChannelDefinition[];
  }) {
    this.runtime = config.runtime;
    this.channels = config.channels;
  }

  async trigger(input: ScheduleDispatchInput): Promise<ScheduleDispatchResult> {
    const scope = new ContextContainer();
    scope.set(ScheduleIdKey, input.scheduleId);
    return await contextStorage.run(scope, async () => {
      if (input.run) return await this.runHandler(input.scheduleId, this.runtime, input.run);
      if (input.markdown !== undefined)
        return { sessions: [await this.runMarkdown(input.markdown)] };
      throw new Error(
        `Schedule "${input.scheduleId}" has neither "run" nor "markdown" — at least one must be set.`,
      );
    });
  }

  async triggerCollection(input: ScheduleCollectionDispatchInput): Promise<ScheduleDispatchResult> {
    const parsed = parseSchedulePayload<unknown>(input.payload, {
      application: input.payload.eve.application,
      collection: input.collectionId,
    });
    const { envelope } = parsed;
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
    const scheduledToken = (run: RunInput) =>
      `${run.channelName ? `${run.channelName}:` : ""}eve-scheduled-send:${
        run.idempotencyKey === undefined
          ? randomUUID()
          : createHash("sha256")
              .update(
                JSON.stringify([occurrence.scheduleId, run.continuationToken, run.idempotencyKey]),
              )
              .digest("hex")
      }`;
    const repeats = new Map<unknown, Map<string, number>>();
    const occurrenceKey = (channel: unknown, target: unknown, message: MessageContent): string => {
      const digest = messageDigest(message);
      const sent = repeats.get(channel) ?? new Map<string, number>();
      repeats.set(channel, sent);
      const slot = JSON.stringify([target, digest]);
      const repeat = sent.get(slot) ?? 0;
      sent.set(slot, repeat + 1);
      return `eve-occurrence:${createHash("sha256")
        .update(JSON.stringify([occurrence.executionId, digest, repeat]))
        .digest("hex")}`;
    };
    const capabilities = { requestInput: false };
    const freshRun = (run: RunInput): RunInput => ({
      ...run,
      auth,
      initiatorAuth: auth,
      capabilities,
      continuationToken: scheduledToken(run),
      continuationConflictCommand:
        run.idempotencyKey === undefined || run.continuationConflictCommand === undefined
          ? undefined
          : { ...run.continuationConflictCommand, capabilities },
    });
    return await contextStorage.run(scope, async () => {
      const runtime: Runtime = {
        ...this.runtime,
        resolveContinuation: async () => undefined,
        dispatchContinuation: async <TCommand extends SessionCommand>(
          delivery: DispatchContinuationInput<TCommand>,
        ) => {
          if (delivery.command.kind !== "send")
            throw new Error("Scheduled channel receive can only start a fresh session.");
          return { status: "session_not_active" } as SessionCommandResult<TCommand>;
        },
        createSession: async (run) => await this.runtime.createSession(freshRun(run)),
      };
      return await this.runHandler(input.collectionId, runtime, (args) =>
        definition.run({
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
        }),
      );
    });
  }

  private async runHandler(
    scheduleId: string,
    runtime: Runtime,
    run: ScheduleRunHandler,
  ): Promise<ScheduleDispatchResult> {
    const sessions: Delivery[] = [];
    const pending: Promise<void>[] = [];
    const rejections: unknown[] = [];
    let settled = false;
    const toChannel = createCrossChannelToFn(runtime, toCrossChannelTargets(this.channels), {
      acceptedDeploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || undefined,
    });
    const args: ScheduleHandlerArgs = {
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
      waitUntil(task) {
        const tracked = Promise.resolve(task).then(
          () => {},
          (reason: unknown) => {
            if (!settled) rejections.push(reason);
            logError(log, "schedule background task failed", reason, { scheduleId });
          },
        );
        if (settled) {
          log.warn(
            "schedule handler called waitUntil after dispatch finished; eve won't wait for it",
            { scheduleId },
          );
          return;
        }
        pending.push(tracked);
      },
    };
    try {
      await run(args);
    } finally {
      while (pending.length > 0) await Promise.all(pending.splice(0));
      settled = true;
    }
    if (rejections.length === 1) throw rejections[0];
    if (rejections.length > 1)
      throw new AggregateError(
        rejections,
        `Schedule "${scheduleId}" had ${rejections.length} failed waitUntil tasks.`,
      );
    return { sessions };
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

function messageDigest(message: MessageContent): string {
  const hash = createHash("sha256");
  const field = (value: string | Uint8Array) => {
    hash.update(`${typeof value === "string" ? Buffer.byteLength(value) : value.byteLength}:`);
    hash.update(value);
  };
  for (const part of typeof message === "string"
    ? [{ type: "text", text: message } as const]
    : message) {
    field(part.type);
    if (part.type === "text") {
      field(part.text);
      continue;
    }
    field(part.mediaType);
    field(part.filename ?? "");
    const { data } = part;
    if (typeof data === "string") {
      field("encoded");
      field(data);
    } else if (data instanceof URL) {
      field("url");
      field(data.href);
    } else {
      field("bytes");
      field(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    }
  }
  return hash.digest("hex");
}

function resolveCreatorAuth(
  resolved: Awaited<ReturnType<DynamicSchedulesDefinition["auth"]>>,
  principal: SchedulePrincipalReference,
): SessionAuthContext {
  if (resolved === null)
    throw new PermanentScheduleMessageError(
      'Scheduled execution is no longer authorized: "auth" returned null for the schedule creator.',
    );
  if (typeof resolved === "object" && "principalId" in resolved) {
    if (
      resolved.principalId !== principal.principalId ||
      resolved.principalType !== principal.type ||
      resolved.authenticator !== principal.authenticator ||
      resolved.issuer !== principal.issuer ||
      resolved.subject !== principal.subject
    )
      throw new PermanentScheduleMessageError(
        "Scheduled execution auth must resolve the schedule creator.",
      );
    return resolved;
  }
  const attributes = (resolved as { readonly attributes?: unknown } | undefined)?.attributes;
  if (typeof attributes !== "object" || attributes === null)
    throw new PermanentScheduleMessageError(
      'Scheduled execution "auth" must return { attributes }, a SessionAuthContext for the schedule creator, or null.',
    );
  const auth: { -readonly [K in keyof SessionAuthContext]: SessionAuthContext[K] } = {
    attributes: attributes as SessionAuthContext["attributes"],
    authenticator: principal.authenticator,
    principalId: principal.principalId,
    principalType: principal.type,
  };
  if (principal.issuer !== undefined) auth.issuer = principal.issuer;
  if (principal.subject !== undefined) auth.subject = principal.subject;
  return auth;
}

export function expectScheduleRun(
  value: unknown,
  logicalPath: string,
  exportName: string | undefined,
): ScheduleRunHandler {
  const definition = value as ScheduleDefinition;
  if (definition === null || typeof definition !== "object")
    throw new Error(
      `Schedule export "${exportName ?? "default"}" from "${logicalPath}" must be an object.`,
    );
  return expectFunction(
    definition.run,
    `Expected the schedule export "${exportName ?? "default"}" from "${logicalPath}" to export a \`run\` handler function.`,
  ) as ScheduleRunHandler;
}
