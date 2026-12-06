import { createHash } from "node:crypto";
import { z } from "zod";
import type { AccessOperation, AccessRequest, SelfImprovementOptions } from "./types.js";
import type { AgentStaticModelDefinition } from "eve";

const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const origin = z.string().refine((value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.origin === value && !u.username && !u.password;
  } catch {
    return false;
  }
}, "Use a clean HTTPS origin without path, query or credentials");
const callback = <T extends (...args: any[]) => any>() =>
  z.custom<T>((v) => typeof v === "function", "Expected a trusted callback");
const staticModel = z.union([
  z.string().min(1),
  z.custom<Exclude<AgentStaticModelDefinition, string>>(
    (v) =>
      !!v &&
      typeof v === "object" &&
      "specificationVersion" in v &&
      ["v2", "v3", "v4"].includes(String(v.specificationVersion)) &&
      "doGenerate" in v &&
      typeof v.doGenerate === "function" &&
      "doStream" in v &&
      typeof v.doStream === "function",
    "Expected an AI Gateway model ID or eve language model",
  ),
]);
const model = z.union([
  staticModel,
  z.object({
    model: staticModel,
    modelContextWindowTokens: z.number().int().positive().optional(),
    reasoning: z
      .enum(["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"])
      .optional(),
  }),
]);
/** Validates the host configuration and refuses automatic shipping without independent proof and a trusted release service. */
export const configSchema = z
  .object({
    instance: segment,
    project: z.object({
      teamId: z.string().regex(/^team_[A-Za-z0-9]+$/),
      projectId: z.string().regex(/^prj_[A-Za-z0-9]+$/),
      productionUrl: origin,
    }),
    repository: z.object({
      owner: segment,
      name: segment,
      branch: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]*$/)
        .default("main"),
      directory: z
        .string()
        .default(".")
        .refine((v) => v === "." || safePath(v), "Expected a relative application directory"),
    }),
    owner: z
      .object({ authenticator: z.string().min(1), principalId: z.string().min(1) })
      .optional(),
    authorize: callback<NonNullable<SelfImprovementOptions["authorize"]>>().optional(),
    models: z.object({ analyst: model, maintainer: model }),
    cron: z
      .string()
      .regex(/^\S+( \S+){4}$/)
      .default("0 10 * * *"),
    timezone: z
      .string()
      .min(1)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }, "Expected a valid IANA timezone")
      .optional(),
    credentials: z
      .object({
        github:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["credentials"]>["github"]>
          >().optional(),
        vercel:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["credentials"]>["vercel"]>
          >().optional(),
      })
      .default({}),
    database: z.enum(["blob", "postgres", "vercel-postgres"]).optional(),
    databaseUrl: callback<() => string>().optional(),
    privacy: z
      .object({
        retentionDays: z.number().int().min(1).max(90).default(7),
        ledgerDays: z.number().int().min(30).max(365).default(90),
        hmacSecret: callback<() => string>().optional(),
      })
      .prefault({}),
    policy: z
      .object({
        mode: z.enum(["propose", "ship"]).default("propose"),
        requiredChecks: z.array(z.string().min(1)).default([]),
        protectedPaths: z.array(z.string().min(1)).default([]),
        maxAttempts: z.number().int().min(1).max(5).default(3),
        maxFiles: z.number().int().min(1).max(100).default(50),
        maxBytes: z.number().int().min(1).max(1_000_000).default(500_000),
      })
      .prefault({}),
    release: z
      .object({ deploy: callback<NonNullable<SelfImprovementOptions["release"]>["deploy"]>() })
      .optional(),
    verification: z
      .object({
        commands: z.array(z.string().min(1)).min(1).optional(),
        authHeaders:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["verification"]>["authHeaders"]>
          >().optional(),
        smoke: z
          .object({
            message: z.string().min(1),
            toolName: z.string().min(1),
            expectedOutput: z.unknown(),
          })
          .optional(),
        change:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["verification"]>["change"]>
          >().optional(),
        runtime:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["verification"]>["runtime"]>
          >().optional(),
        delivery:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["verification"]>["delivery"]>
          >().optional(),
        publisher:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["verification"]>["publisher"]>
          >().optional(),
      })
      .default({}),
    signals: callback<NonNullable<SelfImprovementOptions["signals"]>>().optional(),
    telemetry: z
      .object({
        classify:
          callback<
            NonNullable<NonNullable<SelfImprovementOptions["telemetry"]>["classify"]>
          >().optional(),
        traces: z
          .object({
            maxRuns: z.number().int().min(1).max(2000).default(200),
            concurrency: z.number().int().min(1).max(16).default(6),
          })
          .optional(),
      })
      .default({}),
    report: callback<NonNullable<SelfImprovementOptions["report"]>>().optional(),
  })
  .superRefine((c, ctx) => {
    if (
      c.policy.mode === "ship" &&
      (!c.policy.requiredChecks.length ||
        !c.release ||
        !c.verification.change ||
        !c.verification.smoke ||
        !c.verification.authHeaders ||
        !c.verification.runtime ||
        !c.verification.publisher ||
        !c.report)
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Shipping needs a trusted release.deploy executor, requiredChecks, authenticated smoke, change, runtime and publisher verifiers, and a report callback for rollback failures",
      });
  });
export type Config = z.output<typeof configSchema>;
export function safePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 512 &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    // oxlint-disable-next-line no-control-regex
    !/[\x00-\x1f\x7f]/.test(value) &&
    value.split("/").every((p) => p !== "" && p !== "." && p !== "..")
  );
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function namespace(c: Config): string {
  return digest([
    c.project.teamId,
    c.project.projectId,
    c.repository.owner.toLowerCase(),
    c.repository.name.toLowerCase(),
    c.instance,
  ]).slice(0, 32);
}
const generatedSecrets = new Map<string, string>();
/** The host-supplied pseudonymization key, if any: `privacy.hmacSecret` or the environment. */
export function configuredHmacSecret(c: Config): string | undefined {
  return c.privacy.hmacSecret?.() ?? process.env.EVE_SELF_IMPROVEMENT_HMAC_SECRET;
}
/** Records the key the ledger generated for this instance, after `ensurePseudonymKey` loads it. */
export function rememberGeneratedSecret(c: Config, secret: string): void {
  generatedSecrets.set(namespace(c), secret);
}
/**
 * The pseudonymization key: the host's `privacy.hmacSecret` or `EVE_SELF_IMPROVEMENT_HMAC_SECRET`
 * when set, otherwise the random key the ledger generated on first use. Call `ensurePseudonymKey`
 * first so a generated key is loaded.
 */
export function hmacSecret(c: Config): string {
  const secret = configuredHmacSecret(c) ?? generatedSecrets.get(namespace(c));
  if (!secret || secret.length < 32)
    throw new Error(
      "The pseudonymization key is unavailable: set EVE_SELF_IMPROVEMENT_HMAC_SECRET (32+ characters) or let the private store generate one",
    );
  return secret;
}
export async function credential(c: Config, kind: "github" | "vercel"): Promise<string> {
  const value =
    (await c.credentials[kind]?.()) ??
    process.env[
      kind === "github" ? "EVE_SELF_IMPROVEMENT_GITHUB_TOKEN" : "EVE_SELF_IMPROVEMENT_VERCEL_TOKEN"
    ];
  if (!value?.trim())
    throw new Error(
      `Configure credentials.${kind} or EVE_SELF_IMPROVEMENT_${kind.toUpperCase()}_TOKEN for self-improvement`,
    );
  return value.trim();
}
export function owned(
  c: Config,
  auth: { authenticator?: string; principalId?: string } | null | undefined,
): boolean {
  return (
    c.owner !== undefined &&
    auth?.authenticator === c.owner.authenticator &&
    auth.principalId === c.owner.principalId
  );
}
type AccessContext = {
  session: {
    auth: AccessRequest["auth"];
    schedule?: AccessRequest["schedule"];
  };
  conversation?: AccessRequest["conversation"];
};
export function steeredByOthers(auth: Pick<AccessRequest["auth"], "steeredBy">): boolean {
  return (auth.steeredBy?.length ?? 0) > 0;
}
/**
 * Whether a person may start a cycle, read the ledger, or inspect setup. Never while other
 * people's messages are steering the turn; `authorize` is not asked then. Otherwise a host
 * `authorize` callback decides when configured; otherwise only the configured owner may, and
 * only in a private direct conversation or their own schedule (`doctor` needs just the owner).
 * Without either, only the built-in app schedule can start a cycle. Message text never
 * authorizes.
 */
export async function permitted(
  c: Config,
  ctx: AccessContext,
  operation: AccessOperation,
): Promise<boolean> {
  if (!ctx.session.auth.current || steeredByOthers(ctx.session.auth)) return false;
  if (c.authorize) {
    const request: AccessRequest = {
      operation,
      auth: ctx.session.auth,
      conversation: ctx.conversation,
      schedule: ctx.session.schedule ?? null,
    };
    return (await c.authorize(request)) === true;
  }
  if (!owned(c, ctx.session.auth.current)) return false;
  if (operation === "doctor") return true;
  if (ctx.session.auth.initiator && !owned(c, ctx.session.auth.initiator)) return false;
  const space = ctx.conversation?.space;
  if (space?.type === "direct" && space.visibility === "private") return true;
  return operation === "cycle" && Boolean(ctx.session.schedule) && space?.type !== "shared";
}
export function checkPath(c: Config, path: string): void {
  if (
    !safePath(path) ||
    path
      .split("/")
      .some(
        (p) =>
          [".git", ".eve", ".vercel", "node_modules"].includes(p) ||
          p === ".env" ||
          p.startsWith(".env."),
      ) ||
    path.startsWith(".github/workflows/") ||
    c.policy.protectedPaths.some((p) => path === p || path.startsWith(`${p.replace(/\/$/, "")}/`))
  )
    throw new Error("A candidate path is outside the configured change policy");
}
