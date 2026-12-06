import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { classifyModelCallError } from "#execution/model-port/call/errors.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";

const mocks = vi.hoisted(() => ({
  oidc: vi.fn(),
  readSecret: vi.fn(),
  readSession: vi.fn(),
  readCli: vi.fn(),
  refreshCli: vi.fn(),
}));
vi.mock("#compiled/@vercel/oidc/index.js", () => ({ getVercelOidcToken: mocks.oidc }));
vi.mock("#internal/model-auth/store.js", () => ({
  readModelSecret: mocks.readSecret,
  readVercelSession: mocks.readSession,
  writeVercelSession: vi.fn(),
  modelKeySecretName: (name: string) => (name === "ai-gateway-key" ? name : `${name}-key`),
}));
vi.mock("#platform/vercel/model-auth/cli.js", () => ({
  readVercelCliConnection: mocks.readCli,
  refreshVercelCliConnection: mocks.refreshCli,
}));

import { isMissingModelCredentialError } from "#internal/model-auth/development-broker-protocol.js";
import { localGatewayModel } from "#internal/model-auth/transport.js";
import { resolveGatewayModelCredential } from "#platform/vercel/model-auth/gateway-credential.js";
import { vercelNetwork } from "#platform/vercel/network.js";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("EVE_DEV", "1");
  vi.stubEnv("EVE_DEV_CONTROL_URL", "");
  vi.stubEnv("EVE_MODEL_CONNECTION", "");
  vi.stubEnv("EVE_MODEL_KEY_SOURCE", "");
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  [
    "unlinked OIDC project",
    "",
    () =>
      mocks.oidc.mockRejectedValue(
        new Error(
          "The 'x-vercel-oidc-token' header is missing from the request.\nUnable to find project root directory. Have you linked your project with `vc link?`",
        ),
      ),
  ],
  [
    "missing Vercel CLI auth for OIDC",
    "ai-gateway-project",
    () =>
      mocks.oidc.mockRejectedValue(
        new Error(
          "The 'x-vercel-oidc-token' header is missing from the request.\nNo authentication found. Please log in with the Vercel CLI (vercel login).",
        ),
      ),
  ],
  ["missing Vercel OAuth session", "vercel", () => mocks.readSession.mockResolvedValue(undefined)],
  ["missing Vercel CLI connection", "vercel-cli", () => mocks.readCli.mockResolvedValue(undefined)],
  [
    "missing AI Gateway API key",
    "ai-gateway-key",
    () => mocks.readSecret.mockResolvedValue(undefined),
  ],
])("marks %s as terminal missing gateway credentials", async (_label, connection, setup) => {
  if (connection) vi.stubEnv("EVE_MODEL_CONNECTION", connection);
  setup();
  const error = await resolveGatewayModelCredential(vercelNetwork).catch(
    (thrown: unknown) => thrown,
  );
  expect(isMissingModelCredentialError(error)).toBe(true);
  expect(summarizeKnownError(error)?.id).toBe("gateway-auth-missing-credentials");
  expect(classifyModelCallError(error)).toBe("terminal");
  expect(String(error)).toContain("Run /login");
});

it.each([
  [
    "transient OIDC refresh 503",
    "",
    () =>
      mocks.oidc.mockRejectedValue(
        new Error(
          "The 'x-vercel-oidc-token' header is missing from the request.\nFailed to refresh OIDC token: Service Unavailable",
        ),
      ),
  ],
  [
    "transient OIDC network error",
    "",
    () =>
      mocks.oidc.mockRejectedValue(
        new Error("The 'x-vercel-oidc-token' header is missing from the request.\nfetch failed"),
      ),
  ],
  [
    "locked OS secret store for API key",
    "ai-gateway-key",
    () =>
      mocks.readSecret.mockRejectedValue(
        new Error("Cannot read the OS secret store. Unlock it and retry /login."),
      ),
  ],
  [
    "locked OS secret store for Vercel session",
    "vercel",
    () =>
      mocks.readSession.mockRejectedValue(
        new Error("Cannot read the OS secret store. Unlock it and retry /login."),
      ),
  ],
])("keeps %s distinct from missing gateway credentials", async (_label, connection, setup) => {
  if (connection) vi.stubEnv("EVE_MODEL_CONNECTION", connection);
  setup();
  const error = await resolveGatewayModelCredential(vercelNetwork).catch(
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  expect(isMissingModelCredentialError(error)).toBe(false);
});

it("classifies missing credentials in non-broker eve dev fallback without retrying", async () => {
  vi.stubEnv("EVE_MODEL_CONNECTION", "ai-gateway-key");
  mocks.readSecret.mockResolvedValue(undefined);
  const model = localGatewayModel("openai/gpt-5.6-luna-fast");
  if (!model || typeof model === "string") throw new Error("Expected a Gateway model");
  const error = await Promise.resolve(
    model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] }),
  ).catch((thrown: unknown) => thrown);
  expect(summarizeKnownError(error)?.id).toBe("gateway-auth-missing-credentials");
  expect(classifyModelCallError(error)).toBe("terminal");
  expect(String(error)).toContain("Run /login");
});
