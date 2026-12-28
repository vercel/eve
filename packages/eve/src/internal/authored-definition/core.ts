import { validateScheduleTimezone } from "#shared/schedule-timezone.js";
import { isHarness, type HarnessMount } from "#shared/harness-definition.js";
import { isAgentReasoningDefinition } from "#internal/runtime-model.js";
import { normalizeAgentApproval } from "#internal/authored-definition/approval.js";
import type {
  AgentDefinition,
  AgentBuildDefinition,
  AgentWorkflowDefinition,
} from "#definitions/authoring/agent.js";
import type { ScheduleDefinition, ScheduleRunHandler } from "#definitions/authoring/schedule.js";
import type { SkillDefinition, SkillFileContent } from "#definitions/authoring/skill.js";
import {
  expectAgentToolExposure,
  expectBoolean,
  expectFunction,
  expectObjectRecord,
  expectOnlyKnownKeys,
  expectPositiveInteger,
  expectProviderOptions,
  expectString,
  getOptionalStringRecordProperty,
} from "#internal/authored-module.js";
import {
  AGENT_WORKFLOW_RETENTION_VALUES,
  AGENT_WORKFLOW_VM_VALUES,
  type PublicAgentStaticModelDefinition,
  type SessionUsageLimit,
  type SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { assertDynamicSentinelKeys, isDynamicSentinel } from "#dynamic/definition.js";
import { isDefinedModel } from "#models/definition.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type NormalizedAgentDefinition = Omit<AgentDefinition, "build"> & {
  build?: {
    externalDependencies?: Readonly<AgentBuildDefinition["externalDependencies"]>;
  };
};

export function normalizeAgentDefinition(
  value: unknown,
  message: string,
): Readonly<NormalizedAgentDefinition> {
  if (isDynamicSentinel(value)) {
    throw new Error(
      `${message} agent.ts exports defineAgent(). To choose the model per session, make the model field dynamic: model: defineDynamic(async (ctx) => model) from "eve/models", or model: auto({ ... }).`,
    );
  }
  const record = expectObjectRecord(value, message);
  const inlineFields = (
    [
      "instructions",
      "tools",
      "subagents",
      "sandbox",
      "memory",
      "skills",
      "hooks",
      "connections",
    ] as const
  ).filter((field) => record[field] !== undefined);
  if (inlineFields.length > 0) {
    throw new Error(
      `${message} Filesystem agent.ts cannot declare inline ${inlineFields.map((f) => `"${f}"`).join(", ")}; author them on disk under agent/ instead.`,
    );
  }
  expectOnlyKnownKeys(
    record,
    [
      "approval",
      "build",
      "compaction",
      "defaultTools",
      "description",
      "experimental",
      "limits",
      "model",
      "modelContextWindowTokens",
      "modelOptions",
      "reasoning",
      "tool",
    ],
    message,
  );
  if (record.model === undefined) {
    throw new Error(`${message} The "model" field is required.`);
  }

  const definition: Mutable<NormalizedAgentDefinition> = {
    model: normalizeAgentModel(record.model, message),
  };
  if (
    isDynamicSentinel(definition.model) &&
    (record.modelContextWindowTokens !== undefined || record.modelOptions !== undefined)
  ) {
    throw new Error(
      `${message} A dynamic model returns its "modelContextWindowTokens" and "modelOptions" with the model they describe: return { model, modelContextWindowTokens, modelOptions } from its function.`,
    );
  }

  if (record.description !== undefined) {
    definition.description = expectString(record.description, message);
  }

  if (record.defaultTools !== undefined) {
    definition.defaultTools = expectBoolean(record.defaultTools, message);
  }

  if (record.build !== undefined) {
    definition.build = normalizeAgentBuildDefinition(record.build, message);
  }

  if (record.compaction !== undefined) {
    definition.compaction = normalizeAgentCompactionDefinition(record.compaction, message);
  }

  if (record.experimental !== undefined) {
    definition.experimental = normalizeAgentExperimentalDefinition(record.experimental, message);
  }

  if (record.modelOptions !== undefined) {
    definition.modelOptions = normalizeAgentModelOptions(record.modelOptions, message);
  }

  if (record.modelContextWindowTokens !== undefined) {
    definition.modelContextWindowTokens = expectPositiveInteger(
      record.modelContextWindowTokens,
      message,
    );
  }

  if (record.reasoning !== undefined) {
    definition.reasoning = normalizeAgentReasoningDefinition(record.reasoning, message);
  }

  if (record.tool !== undefined) {
    definition.tool = expectAgentToolExposure(record.tool, message);
  }

  if (record.limits !== undefined) {
    definition.limits = normalizeAgentLimitsDefinition(record.limits, message);
  }

  if (record.approval !== undefined) {
    definition.approval = normalizeAgentApproval(record.approval, message);
  }

  return definition as Readonly<NormalizedAgentDefinition>;
}

function normalizeAgentModel(value: unknown, message: string): NormalizedAgentDefinition["model"] {
  if (!isDynamicSentinel(value)) return value as NormalizedAgentDefinition["model"];
  assertDynamicSentinelKeys(value, `${message} The dynamic "model":`);
  return value as NormalizedAgentDefinition["model"];
}

function normalizeAgentReasoningDefinition(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["reasoning"]> {
  if (!isAgentReasoningDefinition(value)) throw new Error(message);
  return value;
}

function expectPositiveIntegerOrFalse(value: unknown, message: string): number | false {
  if (value === false) {
    return false;
  }

  return expectPositiveInteger(value, message);
}

function normalizeSessionUsageLimitDefinition(
  value: unknown,
  message: string,
): SessionUsageLimitSetting {
  if (typeof value === "function") {
    return value as SessionUsageLimit;
  }
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["limit", "onExceed"], message);
  const limit = expectFunction<SessionUsageLimit>(record.limit, message);
  if (record.onExceed === undefined) {
    return { limit };
  }
  if (record.onExceed !== "ask" && record.onExceed !== "fail") {
    throw new Error(message);
  }
  return { limit, onExceed: record.onExceed };
}

function normalizeAgentLimitsDefinition(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["limits"]> {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["sessionTimeoutMs", "sessionUsage"], message);
  const normalizedDefinition: Mutable<NonNullable<NormalizedAgentDefinition["limits"]>> = {};

  if (record.sessionTimeoutMs !== undefined) {
    normalizedDefinition.sessionTimeoutMs = expectPositiveIntegerOrFalse(
      record.sessionTimeoutMs,
      message,
    );
  }
  if (record.sessionUsage !== undefined) {
    normalizedDefinition.sessionUsage =
      record.sessionUsage === false
        ? false
        : normalizeSessionUsageLimitDefinition(record.sessionUsage, message);
  }
  return normalizedDefinition;
}

function normalizeAgentBuildDefinition(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["build"]> {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["externalDependencies"], message);
  const normalizedDefinition: NormalizedAgentDefinition["build"] = {};

  if (record.externalDependencies !== undefined) {
    if (!Array.isArray(record.externalDependencies)) {
      throw new Error(message);
    }

    normalizedDefinition.externalDependencies = Object.freeze(
      record.externalDependencies.map((entry) => expectString(entry, message)),
    );
  }

  return normalizedDefinition;
}

function normalizeAgentWorkflowDefinition(
  value: unknown,
  message: string,
): AgentWorkflowDefinition {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["modelCallsPerStep", "retention", "vm", "world"], message);
  const normalizedDefinition: Mutable<AgentWorkflowDefinition> = {};

  if (record.modelCallsPerStep !== undefined) {
    normalizedDefinition.modelCallsPerStep = expectPositiveInteger(
      record.modelCallsPerStep,
      message,
    );
  }

  if (record.retention !== undefined) {
    normalizedDefinition.retention = normalizeAllowedWorkflowValue(
      record.retention,
      AGENT_WORKFLOW_RETENTION_VALUES,
      "retention",
      message,
    );
  }

  if (record.vm !== undefined) {
    normalizedDefinition.vm = normalizeAllowedWorkflowValue(
      record.vm,
      AGENT_WORKFLOW_VM_VALUES,
      "vm",
      message,
    );
  }

  if (record.world !== undefined) {
    normalizedDefinition.world = normalizeAgentWorkflowWorldDefinition(record.world, message);
  }

  return normalizedDefinition;
}

function normalizeAllowedWorkflowValue<T extends string | number>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  message: string,
): T {
  const match = allowed.find((accepted) => accepted === value);
  if (match === undefined) {
    const accepted = allowed.map((entry) => JSON.stringify(entry)).join(" or ");
    throw new Error(`${message} "experimental.workflow.${field}" must be ${accepted}.`);
  }

  return match;
}

function normalizeAgentWorkflowWorldDefinition(
  value: unknown,
  message: string,
): NonNullable<AgentWorkflowDefinition["world"]> {
  const packageName = expectString(value, message);
  if (packageName.trim() === "") {
    throw new Error(`${message} "experimental.workflow.world" must be a non-empty package name.`);
  }

  return packageName;
}

function normalizeHarnessMount(value: unknown, message: string): HarnessMount {
  if (value === false || isHarness(value)) return value;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const replace = (value as { readonly replace?: unknown }).replace;
    if (keys.length === 1 && keys[0] === "replace" && isHarness(replace)) {
      return { replace };
    }
  }
  throw new Error(
    `${message} "experimental.harness" must be a harness created with defineHarness(), { replace: harness }, or false.`,
  );
}

function normalizeAgentExperimentalDefinition(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["experimental"]> {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["eagerToolExecution", "harness", "runtime", "workflow"], message);
  const normalizedDefinition: Mutable<NonNullable<NormalizedAgentDefinition["experimental"]>> = {};

  if (record.eagerToolExecution !== undefined) {
    normalizedDefinition.eagerToolExecution = expectBoolean(record.eagerToolExecution, message);
  }

  if (record.harness !== undefined) {
    normalizedDefinition.harness = normalizeHarnessMount(record.harness, message);
  }

  if (record.runtime !== undefined) {
    if (record.runtime !== "workflow" && record.runtime !== "world-actor") {
      throw new Error(`${message} "experimental.runtime" must be "workflow" or "world-actor".`);
    }
    normalizedDefinition.runtime = record.runtime;
  }

  if (record.workflow !== undefined) {
    normalizedDefinition.workflow = normalizeAgentWorkflowDefinition(record.workflow, message);
  }

  return normalizedDefinition;
}

function normalizeAgentModelOptions(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["modelOptions"]> {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(
    record,
    ["experimentalCacheAwareWaits", "gatewayAgentTag", "promptCache", "providerOptions"],
    message,
  );
  const options: Mutable<NonNullable<NormalizedAgentDefinition["modelOptions"]>> = {};

  if (record.providerOptions !== undefined) {
    options.providerOptions = expectProviderOptions(record.providerOptions, message);
  }

  if (record.promptCache !== undefined) {
    options.promptCache = normalizeAgentPromptCache(record.promptCache, message);
  }

  if (record.experimentalCacheAwareWaits !== undefined) {
    options.experimentalCacheAwareWaits = normalizeExperimentalCacheAwareWaits(
      record.experimentalCacheAwareWaits,
      message,
    );
  }

  if (record.gatewayAgentTag !== undefined) {
    options.gatewayAgentTag = expectBoolean(record.gatewayAgentTag, message);
  }

  return options;
}

import {
  normalizeAgentPromptCache,
  normalizeExperimentalCacheAwareWaits,
  normalizeInstructionsDefinition,
} from "#internal/authored-guards.js";

export {
  normalizeAgentPromptCache,
  normalizeExperimentalCacheAwareWaits,
  normalizeInstructionsDefinition,
};

function normalizeAgentCompactionDefinition(
  value: unknown,
  message: string,
): NonNullable<NormalizedAgentDefinition["compaction"]> {
  const record = expectObjectRecord(value, message);
  if ("thresholdPercent" in record) {
    throw new Error(
      `${message} Rename "compaction.thresholdPercent" to "compaction.threshold" (a fraction from 0 to 1).`,
    );
  }
  expectOnlyKnownKeys(record, ["model", "modelContextWindowTokens", "threshold"], message);
  const normalizedDefinition: Mutable<NonNullable<NormalizedAgentDefinition["compaction"]>> = {};

  if (record.model !== undefined) {
    if (isDynamicSentinel(record.model)) {
      throw new Error(
        `${message} "compaction.model" does not support defineDynamic — provide a static model.`,
      );
    }
    if (isDefinedModel(record.model)) {
      throw new Error(
        `${message} "compaction.model" takes a model ID or a model instance. A defineModel value needs a credential, and the summary call can't hold the turn for a sign-in.`,
      );
    }
    normalizedDefinition.model = record.model as PublicAgentStaticModelDefinition;
  }

  if (record.modelContextWindowTokens !== undefined) {
    normalizedDefinition.modelContextWindowTokens = expectPositiveInteger(
      record.modelContextWindowTokens,
      message,
    );
  }

  if (record.threshold !== undefined) {
    const threshold = record.threshold;

    if (
      typeof threshold !== "number" ||
      !Number.isFinite(threshold) ||
      threshold < 0 ||
      threshold > 1
    ) {
      throw new Error(message);
    }

    normalizedDefinition.threshold = threshold;
  }

  return normalizedDefinition;
}

export function normalizeSkillDefinition(value: unknown, message: string): SkillDefinition {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(
    record,
    ["deferred", "description", "files", "license", "content", "metadata"],
    message,
  );
  const definition: Mutable<SkillDefinition> = {
    description: expectString(record.description, message),
    content: expectString(record.content, message),
  };
  if (record.deferred !== undefined) {
    definition.deferred = expectBoolean(record.deferred, message);
  }
  const license = record.license;
  const metadata = getOptionalStringRecordProperty(record, "metadata", message);

  if (license !== undefined) {
    definition.license = expectString(license, message);
  }

  if (metadata !== undefined) {
    definition.metadata = metadata;
  }

  if (record.files !== undefined) {
    definition.files = normalizeSkillFiles(record.files, message);
  }

  return definition;
}

function normalizeSkillFiles(
  value: unknown,
  message: string,
): Readonly<Record<string, SkillFileContent>> {
  const files = expectObjectRecord(value, message);
  const normalized: Record<string, SkillFileContent> = {};

  for (const [filePath, content] of Object.entries(files)) {
    if (typeof content === "string" || content instanceof Uint8Array) {
      normalized[filePath] = content;
      continue;
    }

    throw new Error(`${message} Expected skill file "${filePath}" to be a string or Uint8Array.`);
  }

  return normalized;
}

export function normalizeScheduleDefinition(value: unknown, message: string): ScheduleDefinition {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, ["cron", "timezone", "content", "run"], message);

  const cron = expectString(record.cron, message);
  const hasContent = record.content !== undefined;
  const hasRun = record.run !== undefined;

  if (hasContent && hasRun) {
    throw new Error(
      `${message} Pass either "content" (fire-and-forget) or "run" (handler) — not both.`,
    );
  }
  if (!hasContent && !hasRun) {
    throw new Error(
      `${message} Must provide either "content" (fire-and-forget) or "run" (handler).`,
    );
  }

  const definition: {
    cron: string;
    timezone?: string;
    content?: string;
    run?: ScheduleRunHandler;
  } = { cron };
  if (record.timezone !== undefined) {
    try {
      if (typeof record.timezone !== "string") {
        throw new Error('Expected "timezone" to be an IANA timezone string.');
      }
      definition.timezone = validateScheduleTimezone(record.timezone);
    } catch (error) {
      throw new Error(`${message} ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (hasContent) {
    definition.content = expectString(record.content, message);
  } else {
    definition.run = expectFunction(record.run, message) as ScheduleRunHandler;
  }

  return definition as ScheduleDefinition;
}
