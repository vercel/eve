import type { AgentDefinition, AgentStaticModelDefinition } from "eve";
import type { EveSessionAccess } from "eve/channels/eve";
import { mockModel, type MockModelResponder } from "eve/evals";
import { defineHarness, type Harness } from "eve/experimental/harness";

import { createCalibrationHarness, type CalibrationHarnessOptions } from "./calibration-harness.js";

export {
  clearCalibrationTelemetry,
  createCalibrationHarness,
  createCalibrationTelemetryChannel,
  isStandardProviderModelSlug,
  modelInputTokens,
  readCalibrationTelemetry,
  type CalibrationCallEntry,
  type CalibrationCompactEntry,
  type CalibrationHarnessOptions,
  type CalibrationRatioEntry,
  type CalibrationRequestEntry,
  type CalibrationSessionTelemetry,
} from "./calibration-harness.js";
export { e2eJudgeModel } from "./judge.js";

/**
 * `sessionAccess` for fixtures whose evals watch sessions another channel or a schedule started.
 * On a Vercel deployment, `eve eval --url` authenticates with the project's development OIDC
 * token, which `vercelOidc()` verifies as a same-project `service` principal rather than the
 * deployment's own `runtime` one, so it is a member only of the sessions it creates.
 */
export const e2eEvalDriverAccess: EveSessionAccess = (caller) =>
  caller.authenticator === "oidc" && caller.principalType === "service";

/**
 * Sentinel value for `EVE_E2E_MODEL` that makes fixtures author a
 * deterministic `mockModel()` instead of a real gateway model. The world
 * suites (Vercel, Postgres) set it so infrastructure coverage never depends
 * on live model behavior.
 */
export const MOCK_MODEL_SENTINEL = "mock";

const DEFAULT_MODEL = "openai/gpt-6.1-sol";

// Mock models carry no AI Gateway metadata, so mock-mode configs must state a
// context window explicitly for the compiler. Fixtures that need a specific
// window override it after the spread.
const MOCK_MODEL_CONTEXT_WINDOW_TOKENS = 1_000_000;

/** Harness-owned agent configuration shared by e2e fixture root agents. */
type StaticAgentDefinition = Extract<
  AgentDefinition,
  { readonly model: AgentStaticModelDefinition }
>;

export type E2EAgentConfig = Pick<
  StaticAgentDefinition,
  "experimental" | "model" | "modelContextWindowTokens"
>;

/** Harness-owned configuration for fixture subagents: model identity only. */
export type E2ESubagentConfig = Pick<StaticAgentDefinition, "model" | "modelContextWindowTokens">;

/**
 * A static model handle: a gateway model id string or a deterministic mock
 * instance. Assignable anywhere fixtures author a non-dynamic model
 * (agent `model`, compaction `model`, dynamic selections, subagents).
 */
export type E2EModel = string | ReturnType<typeof mockModel>;

/** Options for {@link e2eAgentConfig} and {@link e2eModel}. */
export interface E2EModelOptions {
  /**
   * Responder (or static reply) used when the harness requests mock models
   * via `EVE_E2E_MODEL=mock`. Defaults to a deterministic echo of the last
   * user message.
   */
  readonly mock?: MockModelResponder | string;
}

/** Options for {@link e2eAgentConfig}. */
export interface E2EAgentConfigOptions extends E2EModelOptions {
  /**
   * Controls the passive live-model calibration observer mounted on live runs
   * (`EVE_E2E_MODEL !== "mock"`). Pass `false` to opt out for fixtures that
   * intentionally test unknown context windows or custom calibration behavior.
   */
  readonly calibration?: boolean | CalibrationHarnessOptions;
  /**
   * Optional fixture harness composed beneath the passive calibration observer
   * when live calibration is active.
   */
  readonly harness?: Harness;
}

/**
 * Resolves the model a fixture agent (or subagent) should author:
 * `EVE_E2E_MODEL=mock` yields a deterministic `mockModel()`, any other value
 * is used as a gateway model id, and the harness default applies when unset.
 */
export function e2eModel(options?: E2EModelOptions): E2EModel {
  const requested = process.env.EVE_E2E_MODEL;

  if (requested === MOCK_MODEL_SENTINEL) {
    return mockModel(options?.mock ?? defaultMockResponder);
  }

  return requested ?? DEFAULT_MODEL;
}

/**
 * Returns the harness-owned configuration shared by e2e fixture root agents:
 * the matrix model from `EVE_E2E_MODEL` (or a mock when the world suite
 * requests one), passive live-model calibration telemetry on real-model runs,
 * and the workflow world override from `EVE_E2E_WORKFLOW_WORLD`.
 */
export function e2eAgentConfig(options?: E2EAgentConfigOptions): E2EAgentConfig {
  const base = e2eSubagentConfig(options);
  const workflowWorld = process.env.EVE_E2E_WORKFLOW_WORLD;
  const calibrationEnabled = typeof base.model === "string" && options?.calibration !== false;
  const calibrationHarness = calibrationEnabled
    ? createCalibrationHarness(
        typeof options?.calibration === "object" ? options.calibration : undefined,
      )
    : undefined;
  const harness =
    calibrationHarness !== undefined && options?.harness !== undefined
      ? defineHarness({ use: [calibrationHarness, options.harness] })
      : (calibrationHarness ?? options?.harness);

  if (workflowWorld === undefined && harness === undefined) {
    return base;
  }

  return {
    ...base,
    experimental: {
      ...(harness !== undefined && { harness }),
      ...(workflowWorld !== undefined && { workflow: { world: workflowWorld } }),
    },
  };
}

/**
 * Returns the harness-owned configuration for fixture subagents: the matrix
 * model (or a mock plus its explicit context window in the world suites),
 * without root-only settings like the workflow world.
 */
export function e2eSubagentConfig(options?: E2EModelOptions): E2ESubagentConfig {
  const model = e2eModel(options);

  if (typeof model === "string") {
    return { model };
  }

  return { model, modelContextWindowTokens: MOCK_MODEL_CONTEXT_WINDOW_TOKENS };
}

const defaultMockResponder: MockModelResponder = ({ lastUserMessage }) =>
  `Mock reply: ${lastUserMessage ?? ""}`;
