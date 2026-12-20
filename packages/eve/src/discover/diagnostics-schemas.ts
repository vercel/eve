import { z } from "zod";
import type { DiscoverDiagnostic, DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";

const discoverDiagnosticSeveritySchema = z.union([z.literal("error"), z.literal("warning")]);

export const discoverDiagnosticSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    severity: discoverDiagnosticSeveritySchema,
    sourcePath: z.string(),
  })
  .strict() satisfies z.ZodType<DiscoverDiagnostic>;

export const discoverDiagnosticsSummarySchema = z
  .object({
    errors: z.number().finite(),
    warnings: z.number().finite(),
  })
  .strict() satisfies z.ZodType<DiscoverDiagnosticsSummary>;
