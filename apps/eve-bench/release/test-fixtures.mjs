// Shared fixtures for the release test modules.
import { NODE_VERSION } from "../src/harnesses/node-runtime.ts";

const sha = "a".repeat(40);

/** Catalog release the tests' `openai/test` model resolves to. */
export const FIXTURE_MODEL_VERSION = { id: "openai/test", released: "2026-01-01" };

/** Stands in for the AI Gateway catalog lookup so tests never reach the network. */
export async function fixtureModelVersion(model) {
  return { ...FIXTURE_MODEL_VERSION, id: model };
}

/** Bundle provenance as the real harnesses record it, plus the declared settings baselines compare. */
export function harnessProvenance(harness, revision = sha) {
  if (harness === "eve") {
    return {
      harness: {
        key: `bundle-${revision.slice(0, 8)}`,
        source: { gitSha: revision },
        reasoning: "high",
        nodeVersion: NODE_VERSION,
        adapterSha256: "adapter",
      },
      harnessSettings: { eve: "installed@1.5.0", reasoning: "high", nodeVersion: NODE_VERSION },
    };
  }
  return {
    harness: {
      key: `${harness}-bundle`,
      name: harness,
      version: "0.85.1",
      sourceSha256: "src",
      hostPrepareMs: 1234,
      containerInstallMs: 0,
      nodeVersion: NODE_VERSION,
      reasoning: "high",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      protocol: "chat-completions",
    },
    harnessSettings: {
      version: "0.85.1",
      reasoning: "high",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      protocol: "chat-completions",
      nodeVersion: NODE_VERSION,
    },
  };
}
