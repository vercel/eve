import { z } from "zod";

import type { FactType, ProgressType } from "./catalog.js";
import { callProgressSchemas, callSchemas } from "./families/call-schemas.js";
import { childSchemas } from "./families/child-schemas.js";
import { contentProgressSchemas, contentSchemas } from "./families/content-schemas.js";
import { contextSchemas } from "./families/context-schemas.js";
import { dataSchemas } from "./families/data-schemas.js";
import { deliverySchemas } from "./families/delivery-schemas.js";
import { interactionSchemas } from "./families/interaction-schemas.js";
import { modelSchemas } from "./families/model-schemas.js";
import { responseSchemas } from "./families/response-schemas.js";
import { sandboxSchemas } from "./families/sandbox-schemas.js";
import { sessionSchemas } from "./families/session-schemas.js";
import { taskSchemas } from "./families/task-schemas.js";
import { turnSchemas } from "./families/turn-schemas.js";
import { usageSchemas } from "./families/usage-schemas.js";

export const FACT_SCHEMAS = {
  ...sessionSchemas,
  ...deliverySchemas,
  ...turnSchemas,
  ...modelSchemas,
  ...contentSchemas,
  ...callSchemas,
  ...taskSchemas,
  ...interactionSchemas,
  ...responseSchemas,
  ...childSchemas,
  ...contextSchemas,
  ...dataSchemas,
  ...sandboxSchemas,
  ...usageSchemas,
} satisfies { readonly [TType in FactType]: z.ZodType };

export const PROGRESS_SCHEMAS = {
  ...contentProgressSchemas,
  ...callProgressSchemas,
} satisfies { readonly [TType in ProgressType]: z.ZodType };

export function schemaViolation(record: unknown, kind: "fact" | "progress"): string | undefined {
  const type =
    record !== null && typeof record === "object"
      ? (record as { readonly type?: unknown }).type
      : undefined;
  if (typeof type !== "string") return `A ${kind} has no type.`;
  const schemas: Readonly<Record<string, z.ZodType>> =
    kind === "fact" ? FACT_SCHEMAS : PROGRESS_SCHEMAS;
  const schema = schemas[type];
  if (schema === undefined) return undefined;
  const parsed = schema.safeParse(record);
  return parsed.success ? undefined : `${type}: ${z.prettifyError(parsed.error)}`;
}
