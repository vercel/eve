import { z } from "zod";
import {
  SANDBOX_PREPARED_ARTIFACTS_KIND,
  SANDBOX_PREPARED_ARTIFACTS_VERSION,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";

const sandboxPreparedArtifactSchema: z.ZodType<SandboxPreparedArtifact> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(sandboxPreparedArtifactSchema),
    z.record(z.string(), sandboxPreparedArtifactSchema),
  ]),
);

export const sandboxPreparedArtifactsManifestSchema: z.ZodType<SandboxPreparedArtifactsManifest> = z
  .object({
    entries: z.array(
      z
        .object({
          artifact: sandboxPreparedArtifactSchema,
          nodeId: z.string().min(1),
          providerName: z.string().min(1),
        })
        .strict(),
    ),
    kind: z.literal(SANDBOX_PREPARED_ARTIFACTS_KIND),
    version: z.literal(SANDBOX_PREPARED_ARTIFACTS_VERSION),
  })
  .strict();
