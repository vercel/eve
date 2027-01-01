import { z } from "zod";
import {
  TASK_STATES,
  type CancelTaskRequest,
  type GetTaskRequest,
  type ListTasksRequest,
  type Message,
  type Part,
  type SendMessageRequest,
  type SubscribeToTaskRequest,
} from "./protocol.js";

const MAX_ID_CHARS = 256;
const MAX_TASK_ID_CHARS = 2048;
const MAX_PARTS = 64;

const metadataSchema = z.record(z.string(), z.json());

const int32 = z.preprocess(
  (value) => (typeof value === "string" && /^-?\d+$/u.test(value) ? Number(value) : value),
  z.number().int(),
);

export const partSchema = z
  .object({
    text: z.string().optional(),
    raw: z.base64().optional(),
    url: z.url({ protocol: /^https?$/u }).optional(),
    data: z.json().optional(),
    metadata: metadataSchema.optional(),
    filename: z.string().max(MAX_ID_CHARS).optional(),
    mediaType: z.string().max(MAX_ID_CHARS).optional(),
  })
  .refine(
    (part) =>
      [part.text, part.raw, part.url, part.data].filter((value) => value !== undefined).length ===
      1,
    { message: "A part must set exactly one of text, raw, url, or data." },
  ) satisfies z.ZodType<Part, unknown>;

export const messageSchema = z.object({
  messageId: z.string().min(1).max(MAX_ID_CHARS),
  contextId: z.string().min(1).max(MAX_ID_CHARS).optional(),
  taskId: z.string().min(1).max(MAX_TASK_ID_CHARS).optional(),
  role: z.enum(["ROLE_USER", "ROLE_AGENT", "ROLE_UNSPECIFIED"]).default("ROLE_UNSPECIFIED"),
  parts: z.array(partSchema).min(1).max(MAX_PARTS),
  metadata: metadataSchema.optional(),
  extensions: z.array(z.string()).optional(),
  referenceTaskIds: z.array(z.string().max(MAX_TASK_ID_CHARS)).optional(),
}) satisfies z.ZodType<Message, unknown>;

const tenantSchema = z.string().max(MAX_ID_CHARS).optional();
const historyLengthSchema = int32.pipe(z.number().nonnegative()).optional();

export const sendMessageRequestSchema = z.object({
  tenant: tenantSchema,
  message: messageSchema,
  configuration: z
    .object({
      acceptedOutputModes: z.array(z.string()).optional(),
      taskPushNotificationConfig: z.unknown().optional(),
      historyLength: historyLengthSchema,
      returnImmediately: z.boolean().optional(),
    })
    .optional(),
  metadata: metadataSchema.optional(),
}) satisfies z.ZodType<SendMessageRequest, unknown>;

export const getTaskRequestSchema = z.object({
  tenant: tenantSchema,
  id: z.string().min(1).max(MAX_TASK_ID_CHARS),
  historyLength: historyLengthSchema,
}) satisfies z.ZodType<GetTaskRequest, unknown>;

export const cancelTaskRequestSchema = z.object({
  tenant: tenantSchema,
  id: z.string().min(1).max(MAX_TASK_ID_CHARS),
  metadata: metadataSchema.optional(),
}) satisfies z.ZodType<CancelTaskRequest, unknown>;

export const listTasksRequestSchema = z.object({
  tenant: tenantSchema,
  contextId: z.string().min(1).max(MAX_ID_CHARS).optional(),
  status: z.enum([...TASK_STATES, "TASK_STATE_UNSPECIFIED"]).optional(),
  pageSize: int32.pipe(z.number().min(1).max(100)).optional(),
  pageToken: z.string().max(1_024).optional(),
  historyLength: historyLengthSchema,
  statusTimestampAfter: z.iso.datetime().optional(),
  includeArtifacts: z.boolean().optional(),
}) satisfies z.ZodType<ListTasksRequest, unknown>;

export const subscribeToTaskRequestSchema = z.object({
  tenant: tenantSchema,
  id: z.string().min(1).max(MAX_TASK_ID_CHARS),
}) satisfies z.ZodType<SubscribeToTaskRequest, unknown>;

export const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
