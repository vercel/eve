import type { HarnessRunContext } from "../../core/harness.ts";

export type CliName = "hermes" | "pi" | "opencode" | "codex";
export type SupportedCliName = Exclude<CliName, "hermes">;
export interface CliOptions {
  readonly version: string;
  readonly baseUrl?: string;
  readonly reasoning?: string;
}

export const GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const EXACT_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;

export function validateOptions(name: CliName, options: CliOptions): SupportedCliName {
  if (name === "hermes") {
    throw new Error(
      "Hermes is not supported by this adapter: Harbor installs a mutable main/scripts/install.sh and only establishes OPENAI_BASE_URL routing for openai/*, not Gateway DeepSeek. A pinned, audited Python/uv bundle and verified custom-provider routing are required; no fallback agent is run.",
    );
  }
  if (!["pi", "opencode", "codex"].includes(name)) throw new Error("Unsupported CLI harness");
  if (!EXACT_VERSION.test(options.version ?? "")) {
    throw new Error(
      "CLI harness requires an explicit exact version (for example 1.2.3); tags, ranges, and latest are not allowed.",
    );
  }
  let url: URL;
  try {
    url = new URL(options.baseUrl ?? GATEWAY_BASE_URL);
  } catch {
    throw new Error(
      "CLI baseUrl must be an HTTPS API base URL without credentials, query, or fragment.",
    );
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(
      "CLI baseUrl must be an HTTPS API base URL without credentials, query, or fragment.",
    );
  }
  if (options.reasoning !== undefined) {
    const allowed =
      name === "pi"
        ? ["off", "minimal", "low", "medium", "high", "xhigh"]
        : name === "codex"
          ? ["none", "minimal", "low", "medium", "high", "xhigh"]
          : undefined;
    if (
      allowed
        ? !allowed.includes(options.reasoning)
        : !/^[a-zA-Z0-9_-]{1,64}$/.test(options.reasoning)
    ) {
      throw new Error(`Unsupported ${name} reasoning value`);
    }
  }
  return name;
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

export function packageName(name: SupportedCliName, version: string): string {
  if (name === "codex") return "@openai/codex";
  if (name === "opencode") return "opencode-ai";
  const [major, minor] = version.split(".").map(Number);
  // Harbor pi.py changes package namespace at 0.74.0 (prereleases precede it).
  return major === 0 && (minor! < 74 || (minor === 74 && version.startsWith("0.74.0-")))
    ? "@mariozechner/pi-coding-agent"
    : "@earendil-works/pi-coding-agent";
}

export type CliProtocol = "chat-completions" | "responses" | "anthropic-messages";

/**
 * The wire API a CLI harness uses for a model. pi sends Anthropic models over AI Gateway's
 * Anthropic Messages API: pi marks the prompt with `cache_control` there, and Claude's signed
 * thinking round-trips natively. Over Chat Completions pi sends no cache markers, so every
 * Anthropic step was billed as uncached input. Other models keep Chat Completions.
 */
export function cliProtocol(name: SupportedCliName, model: string): CliProtocol {
  if (name === "codex") return "responses";
  return name === "pi" && model.startsWith("anthropic/")
    ? "anthropic-messages"
    : "chat-completions";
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
  readonly stdin?: string;
  readonly env: Record<string, string>;
  readonly configs: readonly { readonly path: string; readonly content: string }[];
  readonly protocol: CliProtocol;
}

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

/** Native commands/config follow Harbor installed/{pi,opencode,codex}.py at
 * 2fe1615503fed39ad82b7ce09b22497996b30f1f. Gateway model IDs deliberately stay intact.
 */
export function executionPlan(
  name: SupportedCliName,
  options: CliOptions,
  ctx: HarnessRunContext,
  runtimeDir: string,
  instruction: string,
): ExecutionPlan {
  validateOptions(name, options);
  validateModel(ctx.model);
  const baseUrl = options.baseUrl ?? GATEWAY_BASE_URL;
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  if (name === "pi") {
    // pi's built-in MCP support reads PI_CODING_AGENT_DIR/mcp.json. `direct` exposure declares each
    // task tool to the model as `mcp__<server>__<tool>`, as eve and OpenCode declare theirs, rather
    // than behind pi's default codemode tool; pi's first prompt waits for direct servers to connect.
    const mcpServers = ctx.mcpServers.filter((server) => server.transport === "streamable-http");
    const mcpConfig = json({
      mcpServers: Object.fromEntries(
        mcpServers.map((server) => [
          server.name,
          { type: "streamable-http", url: server.url, exposure: "direct" },
        ]),
      ),
    });
    const protocol = cliProtocol(name, ctx.model);
    const thinking = options.reasoning ? { reasoning: options.reasoning !== "off" } : {};
    // pi's own catalog entries for AI Gateway Claude models take this shape; the Anthropic SDK
    // appends /v1/messages to the base URL itself. Like those entries (pi 1.7.0), every Claude
    // model replays empty thinking signatures instead of converting its thinking to text.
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
                ...(anthropicThinkingLevelMap(ctx.model)
                  ? { thinkingLevelMap: anthropicThinkingLevelMap(ctx.model) }
                  : {}),
                compat: {
                  allowEmptySignature: true,
                  ...(adaptiveThinkingModel(ctx.model) ? { forceAdaptiveThinking: true } : {}),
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
      // pi 0.80.3's parseArgs treats -- as an unknown flag. main.readPipedStdin
      // passes stdin to prepareInitialMessage without flag or @file interpretation.
      stdin: instruction,
      env: { PI_CODING_AGENT_DIR: `${runtimeDir}/pi` },
      configs: [
        {
          path: `${runtimeDir}/pi/models.json`,
          content: json({ providers: { "eve-bench-gateway": provider } }),
        },
        { path: `${runtimeDir}/pi/mcp.json`, content: mcpConfig },
      ],
    };
  }
  if (name === "opencode") {
    return {
      protocol: "chat-completions",
      // Only the first component selects the CLI provider; the API ID stays intact.
      args: [
        `--model=eve-bench-gateway/${ctx.model}`,
        "run",
        "--format=json",
        ...(options.reasoning ? ["--variant", options.reasoning] : []),
        "--thinking",
        "--dangerously-skip-permissions",
        "--",
        instruction,
      ],
      env: {
        OPENCODE_FAKE_VCS: "git",
        XDG_CONFIG_HOME: `${runtimeDir}/opencode/xdg-config`,
        XDG_CACHE_HOME: `${runtimeDir}/opencode/xdg-cache`,
        XDG_DATA_HOME: `${runtimeDir}/opencode/xdg-data`,
        XDG_STATE_HOME: `${runtimeDir}/opencode/xdg-state`,
      },
      configs: [
        {
          path: `${runtimeDir}/opencode/xdg-config/opencode/opencode.json`,
          // Harbor's mimo.py (OpenCode derivative) documents the compatible SDK override.
          // OpenCode provider.ts resolves single-entry provider.env into the SDK API key.
          content: json({
            provider: {
              "eve-bench-gateway": {
                npm: "@ai-sdk/openai-compatible",
                env: ["OPENAI_API_KEY"],
                options: { baseURL: baseUrl },
                models: {
                  [ctx.model]: options.reasoning
                    ? {
                        reasoning: true,
                        variants: { [options.reasoning]: { reasoningEffort: options.reasoning } },
                      }
                    : {},
                },
              },
            },
          }),
        },
      ],
    };
  }
  return {
    protocol: "responses",
    args: [
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--model",
      ctx.model,
      "--json",
      "--enable",
      "unified_exec",
      ...(options.reasoning ? ["-c", `model_reasoning_effort=${options.reasoning}`] : []),
      "--",
      instruction,
    ],
    env: { CODEX_HOME: `${runtimeDir}/codex`, OPENAI_BASE_URL: baseUrl },
    configs: [
      {
        path: `${runtimeDir}/codex/config.toml`,
        // Unlike Harbor's auth.json, Codex's native env_key needs no persisted credential.
        // Source: openai/codex, codex-rs/model-provider-info/src/lib.rs, ModelProviderInfo.
        content:
          `model_provider = "eve-bench-gateway"\nopenai_base_url = ${JSON.stringify(baseUrl)}\n` +
          `[model_providers.eve-bench-gateway]\nname = "eve-bench-gateway"\n` +
          `base_url = ${JSON.stringify(baseUrl)}\nwire_api = "responses"\n` +
          `env_key = "AI_GATEWAY_API_KEY"\nrequires_openai_auth = false\n`,
      },
    ],
  };
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
