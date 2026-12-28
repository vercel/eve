import type {
  LocalSlackChannelOptionsInput,
  SlackSimulatorChannelOptions,
} from "#channels/slack/testing/types.js";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isHostedVercelDeployment(): boolean {
  const env = process.env;
  return (
    env.VERCEL_ENV === "production" ||
    env.VERCEL_ENV === "preview" ||
    (typeof env.VERCEL_REGION === "string" && env.VERCEL_REGION.trim().length > 0)
  );
}

function assertLoopbackHttpUrl(raw: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new TypeError(`${field} must be a valid loopback http:// URL. Received: ${raw}`);
  }
  if (parsed.protocol !== "http:") {
    throw new TypeError(`${field} must use the http: protocol on loopback. Received: ${raw}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new TypeError(
      `${field} must target a loopback host (127.0.0.1, localhost, or [::1]). Received: ${parsed.hostname}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new TypeError(`${field} must not include embedded URL credentials.`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError(`${field} must not include a query string or fragment.`);
  }
  return parsed.href.endsWith("/") ? parsed.href : `${parsed.href}/`;
}

/**
 * Builds `slackChannel()` options pointing at a loopback Slack simulator server.
 *
 * Returns `undefined` when running on a hosted Vercel deployment (`VERCEL_ENV` of `production` or
 * `preview`, or `VERCEL_REGION` set). Locally, validates that `apiBaseUrl` (and optional
 * `fileBaseUrl`) are credential-free loopback `http://` URLs with non-empty `botToken` and
 * `signingSecret`, throwing an actionable `TypeError` on invalid input so typos never silently
 * fall back to a live Slack workspace.
 */
export function createLocalSlackChannelOptions(
  input: LocalSlackChannelOptionsInput,
): SlackSimulatorChannelOptions | undefined {
  if (isHostedVercelDeployment()) return undefined;
  const apiBaseUrl = assertLoopbackHttpUrl(input.apiBaseUrl, "apiBaseUrl");
  const fileBaseUrl =
    input.fileBaseUrl === undefined
      ? `${new URL(apiBaseUrl).origin}/files/`
      : assertLoopbackHttpUrl(input.fileBaseUrl, "fileBaseUrl");
  const botToken = input.botToken.trim();
  const signingSecret = input.signingSecret.trim();
  if (botToken.length === 0) {
    throw new TypeError("botToken must be a non-empty string.");
  }
  if (signingSecret.length === 0) {
    throw new TypeError("signingSecret must be a non-empty string.");
  }
  return {
    api: { apiBaseUrl, fileBaseUrl },
    credentials: { botToken, signingSecret },
  };
}
