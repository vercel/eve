import { defineExtension } from "eve/extension";
import type { MemoryDocumentBackend } from "eve/memory/file";
import type { ApprovalResponsePolicy } from "eve/tools/approval";
import { z } from "zod";

type StandardConfigSchema<Input, Output = Input> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) =>
      | { readonly value: Output; readonly issues?: undefined }
      | {
          readonly issues: ReadonlyArray<{
            readonly message: string;
            readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
          }>;
        }
      | Promise<
          | { readonly value: Output; readonly issues?: undefined }
          | {
              readonly issues: ReadonlyArray<{
                readonly message: string;
                readonly path?:
                  | ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
                  | undefined;
              }>;
            }
        >;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
};

interface CustomSkillsApprovalConfig {
  /**
   * Decides whether a change runs, asks a person, or is refused.
   * Defaults to `defaultSkillApproval`, which asks before publishing,
   * rolling back, or removing, and before any change goes live in a
   * shared scope.
   */
  readonly request?: SkillApprovalRule | undefined;
  /**
   * Decides who may answer an approval. Defaults to eve's rule: only the
   * person who asked.
   */
  readonly response?: ApprovalResponsePolicy | undefined;
}

interface CustomSkillsLimitsConfig {
  readonly maxSkills?: number | undefined;
  readonly maxAlwaysOn?: number | undefined;
  readonly maxAlwaysOnCharacters?: number | undefined;
  readonly maxNameLength?: number | undefined;
  readonly maxDescriptionLength?: number | undefined;
  readonly maxInstructionsLength?: number | undefined;
}

interface CustomSkillsExtensionConfigInput {
  /**
   * The document store for skills. Defaults to private Vercel Blob when
   * `BLOB_READ_WRITE_TOKEN` or `BLOB_STORE_ID` is set; without either, no
   * skills load and the tools report that storage is missing. Pass
   * `inMemory()` from `eve/memory/file` for local development and tests.
   */
  readonly storage?: MemoryDocumentBackend | undefined;
  /**
   * Key prefix for every document in `storage`. Give each agent that shares
   * a store its own namespace, or they share every user's skills. Defaults
   * to `custom-skills`.
   */
  readonly namespace?: string | undefined;
  /** Your own storage, such as database tables. Replaces `storage`. */
  readonly repository?: SkillRepository | undefined;
  /**
   * The scopes whose skills apply on a turn, in precedence order. Defaults
   * to `defaultScopes` from `eve/experimental/extensions/custom-skills/policies`: the
   * caller's personal skills plus the shared skills of the conversation's
   * channel or group.
   */
  readonly scopes?: SkillScopeResolver | undefined;
  readonly approval?: CustomSkillsApprovalConfig | undefined;
  /**
   * Checks a skill's description and instructions on save, publish, and
   * mode changes. Replaces the built-in rules (`defaultSkillValidator` from
   * `eve/experimental/extensions/custom-skills/policies`): routing descriptions for
   * on-demand and deferred skills, and warnings for instructions that try to
   * override higher-priority rules. Required fields, `limits`, and control
   * characters are always checked.
   */
  readonly validate?: SkillValidator | undefined;
  readonly limits?: CustomSkillsLimitsConfig | undefined;
  /**
   * Called after each successful change, with who asked and who approved,
   * for audit logs or mirroring an inventory. Failures are logged, not
   * surfaced to the model.
   */
  readonly onChange?: ((event: SkillChangeEvent) => void | Promise<void>) | undefined;
}

interface CustomSkillsExtensionConfigOutput extends CustomSkillsExtensionConfigInput {
  readonly approval: CustomSkillsApprovalConfig;
  readonly limits: CustomSkillsLimitsConfig;
}

import type { SkillRepository } from "./lib/repository.ts";
import type {
  SkillApprovalRule,
  SkillChangeEvent,
  SkillScopeResolver,
  SkillValidator,
} from "./lib/types.ts";

export type {
  SkillApprovalRule,
  SkillChangeEvent,
  SkillScope,
  SkillScopeResolver,
  SkillValidator,
  StoredSkill,
} from "./lib/types.ts";

export { default as create } from "./tools/create.ts";
export { default as list } from "./tools/list.ts";
export { default as publish } from "./tools/publish.ts";
export { default as read } from "./tools/read.ts";
export { default as remove } from "./tools/remove.ts";
export { default as set_mode } from "./tools/set_mode.ts";

const fn = <T>() => z.custom<T>((value) => typeof value === "function");
const object = <T>() => z.custom<T>((value) => typeof value === "object" && value !== null);
const limit = (max: number) => z.number().int().positive().max(max).optional();

const customSkillsConfigSchema: StandardConfigSchema<
  CustomSkillsExtensionConfigInput,
  CustomSkillsExtensionConfigOutput
> = z.object({
  storage: object<MemoryDocumentBackend>().optional(),
  namespace: z.string().min(1).max(200).optional(),
  repository: object<SkillRepository>().optional(),
  scopes: fn<SkillScopeResolver>().optional(),
  approval: z
    .object({
      request: fn<SkillApprovalRule>().optional(),
      response: fn<ApprovalResponsePolicy>().optional(),
    })
    .default({}),
  validate: fn<SkillValidator>().optional(),
  limits: z
    .object({
      maxSkills: limit(10_000),
      maxAlwaysOn: limit(100),
      maxAlwaysOnCharacters: limit(200_000),
      maxNameLength: limit(64),
      maxDescriptionLength: limit(2_000),
      maxInstructionsLength: limit(200_000),
    })
    .default({}),
  onChange: fn<(event: SkillChangeEvent) => void | Promise<void>>().optional(),
});

/**
 * Lets the people who talk to an agent save their own versioned skills.
 * Experimental: this extension and its options may change in any release.
 * See `docs/experimental/custom-skills.md`.
 */
export default defineExtension({
  config: customSkillsConfigSchema,
});
