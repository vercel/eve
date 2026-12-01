import { defineExtension } from "eve/extension";
import type { MemoryDocumentBackend } from "eve/memory/file";
import type { ApprovalResponsePolicy } from "eve/tools/approval";
import { z } from "zod";

import type {
  SkillApprovalRule,
  SkillChangeEvent,
  SkillRepository,
  SkillScopeResolver,
  SkillValidator,
} from "./lib/types.ts";

export type {
  SkillApprovalRule,
  SkillChangeEvent,
  SkillScope,
  SkillScopeResolver,
  SkillValidator,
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

/**
 * Lets the people who talk to an agent save their own versioned skills.
 * Experimental: this extension and its options may change in any release.
 * See `docs/experimental/custom-skills.md`.
 */
export default defineExtension({
  config: z.object({
    /** The document store for skills; defaults to private Vercel Blob when `BLOB_READ_WRITE_TOKEN` or `BLOB_STORE_ID` is set. */
    storage: object<MemoryDocumentBackend>().optional(),
    /** Key prefix for every document in `storage`, so agents sharing a store don't share every user's skills. Defaults to `custom-skills`. */
    namespace: z.string().min(1).max(200).optional(),
    /** Your own storage, such as database tables. Replaces `storage`. */
    repository: object<SkillRepository>().optional(),
    /** The scopes whose skills apply on a turn, in precedence order. Defaults to `defaultScopes` from `/policies`. */
    scopes: fn<SkillScopeResolver>().optional(),
    approval: z
      .object({
        /** Decides whether a change runs, asks a person, or is refused. Defaults to `defaultSkillApproval`. */
        request: fn<SkillApprovalRule>().optional(),
        /** Decides who may answer an approval. Defaults to eve's rule: only the person who asked. */
        response: fn<ApprovalResponsePolicy>().optional(),
      })
      .default({}),
    /** Replaces the built-in content rules (`defaultSkillValidator` from `/policies`). Required fields, `limits`, and control characters are always checked. */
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
    /** Called after each successful change, with who asked and who approved; failures are logged, not surfaced to the model. */
    onChange: fn<(event: SkillChangeEvent) => void | Promise<void>>().optional(),
  }),
});
