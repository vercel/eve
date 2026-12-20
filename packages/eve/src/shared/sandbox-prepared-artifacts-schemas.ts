import { z } from "zod";
import { jsonValueSchema } from "#shared/json-schemas.js";
import {
  SANDBOX_PREPARED_ARTIFACTS_KIND,
  SANDBOX_PREPARED_ARTIFACTS_VERSION,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";

export const sandboxPreparedArtifactsManifestSchema: z.ZodType<SandboxPreparedArtifactsManifest> = z
  .object({
    entries: z.array(
      z
        .object({
          artifact: jsonValueSchema,
          nodeId: z.string().min(1),
          providerName: z.string().min(1),
        })
        .strict(),
    ),
    kind: z.literal(SANDBOX_PREPARED_ARTIFACTS_KIND),
    version: z.literal(SANDBOX_PREPARED_ARTIFACTS_VERSION),
  })
  .strict();
