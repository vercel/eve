import type { HarnessRunContext } from "../../core/harness.ts";

export interface CliOptions {
  readonly version: string;
  readonly baseUrl?: string;
  readonly reasoning?: string;
}

export const GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const EXACT_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const REASONING = ["off", "minimal", "low", "medium", "high", "xhigh"];

/**
 * Credentials the trial forwards that CLI harnesses keep from what they do not need them for: pi's
 * setup call, Codex's shell tools, and Hermes' process after it derives its own key.
 */
export const WITHHELD_CREDENTIAL_ENV: readonly string[] = [
  "AI_GATEWAY_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "VERCEL_OIDC_TOKEN",
];

export function validateOptions(options: CliOptions): void {
  if (!EXACT_VERSION.test(options.version ?? "")) {
    throw new Error(
      "CLI harness requires an explicit exact version (for example 1.2.3); tags, ranges, and latest are not allowed.",
    );
  }
  const url = URL.parse(options.baseUrl ?? GATEWAY_BASE_URL);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(
      "CLI baseUrl must be an HTTPS API base URL without credentials, query, or fragment.",
    );
  }
  if (options.reasoning !== undefined && !REASONING.includes(options.reasoning)) {
    throw new Error("Unsupported pi reasoning value");
  }
}

export function validateModel(model: string): void {
  if (
    model.length > 256 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9/._:-]*$/.test(model)
  ) {
    throw new Error(
      "CLI model must be a full provider-qualified model ID, without whitespace or control characters.",
    );
  }
}

/** pi's npm package, whose namespace changed at 0.74.0 (its prereleases precede it), as in Harbor pi.py. */
export function packageName(version: string): string {
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && (minor! < 74 || (minor === 74 && version.startsWith("0.74.0-")))
    ? "@mariozechner/pi-coding-agent"
    : "@earendil-works/pi-coding-agent";
}

export type CliProtocol = "chat-completions" | "anthropic-messages";

/**
 * The wire API pi uses for a model. pi sends Anthropic models over AI Gateway's Anthropic Messages
 * API: pi marks the prompt with `cache_control` there, and Claude's signed thinking round-trips
 * natively. Over Chat Completions pi sends no cache markers, so every Anthropic step was billed as
 * uncached input. Other models keep Chat Completions.
 */
export function cliProtocol(model: string): CliProtocol {
  return model.startsWith("anthropic/") ? "anthropic-messages" : "chat-completions";
}

/** `{ family, version }` of a gateway Claude ID; minors stop at two digits, so dated IDs read as x.0. */
function claudeVersion(model: string): { family: string; version: number } | undefined {
  const match =
    /^anthropic\/claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d{1,2}))?(?=$|[.-])/u.exec(model);
  return match
    ? { family: match[1]!, version: Number(match[2]) + Number(match[3] ?? 0) / 100 }
    : undefined;
}

/**
 * Claude models that take adaptive thinking (`thinking.type: "adaptive"` plus an effort), as pi's
 * built-in AI Gateway catalog marks every Opus, Sonnet, Haiku, and Fable from 4.6 on. pi sends
 * older Claude models budget-based thinking.
 */
export function adaptiveThinkingModel(model: string): boolean {
  return (claudeVersion(model)?.version ?? 0) >= 4.06;
}

/**
 * The thinking levels pi's AI Gateway catalog gives the model's family: native `xhigh` from Opus,
 * Sonnet, and Haiku 4.7 and on Fable, `max` from 4.6, and `off: null` where thinking cannot be
 * turned off (Fable, Opus 5.5+, and Sonnet 5.5+). Without the map pi clamps `xhigh` to `high`.
 */
export function anthropicThinkingLevelMap(
  model: string,
): Record<string, string | null> | undefined {
  const claude = claudeVersion(model);
  if (!claude || claude.version < 4.06) return undefined;
  if (claude.family === "fable" || (claude.family !== "haiku" && claude.version >= 5.05)) {
    return { xhigh: "xhigh", max: "max", off: null };
  }
  return claude.version >= 4.07 ? { xhigh: "xhigh", max: "max" } : { max: "max" };
}

export interface ExecutionPlan {
  readonly args: string[];
  readonly stdin: string;
  readonly env: Record<string, string>;
  readonly configs: readonly { readonly path: string; readonly content: string }[];
  readonly protocol: CliProtocol;
}

/** The container's own environment (image ENV, HOME, PATH) plus the plan's harness-owned paths. */
export function cliEnv(
  env: Readonly<Record<string, string | undefined>>,
  planEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      !WITHHELD_CREDENTIAL_ENV.includes(key) &&
      !key.startsWith("EVE_BENCH_CLI_")
    )
      inherited[key] = value;
  }
  return { ...inherited, ...planEnv };
}

/**
 * pi's command and config, after Harbor installed/pi.py at
 * 2fe1615503fed39ad82b7ce09b22497996b30f1f; gateway model IDs stay intact. pi's built-in MCP
 * support reads PI_CODING_AGENT_DIR/mcp.json, where `direct` exposure declares each task tool to
 * the model as `mcp__<server>__<tool>`, as eve and OpenCode declare theirs, rather than behind pi's
 * default codemode tool; pi's first prompt waits for direct servers to connect. Anthropic models
 * take the shape of pi's own catalog entries for AI Gateway Claude models (the Anthropic SDK
 * appends /v1/messages to the base URL itself) and, like those entries (pi 1.7.0), replay empty
 * thinking signatures instead of converting their thinking to text. The instruction goes on stdin:
 * pi 0.80.3's parseArgs treats -- as an unknown flag, and main.readPipedStdin passes stdin to
 * prepareInitialMessage without flag or @file interpretation.
 */
export function executionPlan(
  options: CliOptions,
  ctx: HarnessRunContext,
  runtimeDir: string,
  instruction: string,
): ExecutionPlan {
  validateOptions(options);
  validateModel(ctx.model);
  const baseUrl = options.baseUrl ?? GATEWAY_BASE_URL;
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const servers = ctx.mcpServers.filter((server) => server.transport === "streamable-http");
  const protocol = cliProtocol(ctx.model);
  const thinking = options.reasoning ? { reasoning: options.reasoning !== "off" } : {};
  const levels = anthropicThinkingLevelMap(ctx.model);
  const provider =
    protocol === "anthropic-messages"
      ? {
          baseUrl: baseUrl.replace(/\/v1\/?$/u, ""),
          apiKey: "$AI_GATEWAY_API_KEY",
          api: "anthropic-messages",
          models: [
            {
              id: ctx.model,
              ...thinking,
              thinkingLevelMap: levels,
              compat: {
                allowEmptySignature: true,
                forceAdaptiveThinking: adaptiveThinkingModel(ctx.model) || undefined,
              },
            },
          ],
        }
      : {
          baseUrl,
          apiKey: "$AI_GATEWAY_API_KEY",
          api: "openai-completions",
          models: [{ id: ctx.model, ...thinking }],
        };
  return {
    protocol,
    args: [
      "--print",
      "--mode",
      "json",
      "--session-dir",
      `${runtimeDir}/pi/sessions`,
      "--provider",
      "eve-bench-gateway",
      "--model",
      ctx.model,
      ...(options.reasoning ? ["--thinking", options.reasoning] : []),
    ],
    stdin: instruction,
    env: { PI_CODING_AGENT_DIR: `${runtimeDir}/pi` },
    configs: [
      {
        path: `${runtimeDir}/pi/models.json`,
        content: json({ providers: { "eve-bench-gateway": provider } }),
      },
      {
        path: `${runtimeDir}/pi/mcp.json`,
        content: json({
          mcpServers: Object.fromEntries(
            servers.map((server) => [
              server.name,
              { type: "streamable-http", url: server.url, exposure: "direct" },
            ]),
          ),
        }),
      },
    ],
  };
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
