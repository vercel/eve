import { describe, expect, it } from "vitest";

import { normalizeInlineSandbox } from "#hosts/runtime/inline-sandbox.js";
import { defineSandboxProvider } from "#sandbox/provider.js";

function makeTestSandboxEnvironment(withPrepare: boolean) {
  return defineSandboxProvider({
    environment: () => ({
      onSessionEnd: async () => undefined,
      prepare: async () => ({}),
      resume: async () => {
        throw new Error("not used");
      },
      start: async () => {
        throw new Error("not used");
      },
    }),
    name: "inline-rev-test",
  }).environment(withPrepare ? { prepare: async () => undefined } : {});
}

describe("normalizeInlineSandbox sourceRevision", () => {
  it("uses a random revision fallback when no deployment, code, or explicit revision is configured", () => {
    const prevDeploy = process.env.VERCEL_DEPLOYMENT_ID;
    const prevCode = process.env.EVE_CODE_REVISION;
    const prevWorkflow = process.env.WORKFLOW_DEPLOYMENT_ID;
    const env = makeTestSandboxEnvironment(true);

    try {
      delete process.env.VERCEL_DEPLOYMENT_ID;
      delete process.env.EVE_CODE_REVISION;
      delete process.env.WORKFLOW_DEPLOYMENT_ID;

      const first = normalizeInlineSandbox(env, "coder", "root", "/tmp/a", undefined, undefined, [
        "/tmp/ws",
      ]);
      const second = normalizeInlineSandbox(env, "coder", "root", "/tmp/b", undefined, undefined, [
        "/tmp/ws",
      ]);

      expect(first.registry.sandbox.definition.revisionHash).not.toBe(
        second.registry.sandbox.definition.revisionHash,
      );
      expect(first.registry.sandbox.definition.revisionHash).toMatch(/^inline:coder:/);
    } finally {
      if (prevDeploy === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeploy;
      if (prevCode === undefined) delete process.env.EVE_CODE_REVISION;
      else process.env.EVE_CODE_REVISION = prevCode;
      if (prevWorkflow === undefined) delete process.env.WORKFLOW_DEPLOYMENT_ID;
      else process.env.WORKFLOW_DEPLOYMENT_ID = prevWorkflow;
    }
  });

  it("uses a deterministic hash when a deployment or code revision is available and respects explicit revisions", () => {
    const prevDeploy = process.env.VERCEL_DEPLOYMENT_ID;
    const prevCode = process.env.EVE_CODE_REVISION;
    const prevWorkflow = process.env.WORKFLOW_DEPLOYMENT_ID;
    const env = makeTestSandboxEnvironment(true);
    const staticEnv = makeTestSandboxEnvironment(false);

    try {
      delete process.env.VERCEL_DEPLOYMENT_ID;
      delete process.env.WORKFLOW_DEPLOYMENT_ID;
      process.env.EVE_CODE_REVISION = "rev_abc_1";

      const a = normalizeInlineSandbox(env, "coder", "root", "/tmp/a");
      const b = normalizeInlineSandbox(env, "coder", "root", "/tmp/b");
      expect(a.registry.sandbox.definition.revisionHash).toBe(
        b.registry.sandbox.definition.revisionHash,
      );

      process.env.EVE_CODE_REVISION = "rev_abc_2";
      const c = normalizeInlineSandbox(env, "coder", "root", "/tmp/c");
      expect(c.registry.sandbox.definition.revisionHash).not.toBe(
        a.registry.sandbox.definition.revisionHash,
      );

      const explicit = normalizeInlineSandbox(
        { environment: env, revision: "v1-pinned" },
        "coder",
        "root",
        "/tmp/d",
      );
      expect(explicit.registry.sandbox.definition.revisionHash).toBe("inline:coder:v1-pinned");

      const staticInfo = normalizeInlineSandbox(staticEnv, "coder", "root", "/tmp/e");
      expect(staticInfo.registry.sandbox.definition.revisionHash).toBe(
        "inline:coder:inline-rev-test:static",
      );
    } finally {
      if (prevDeploy === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeploy;
      if (prevCode === undefined) delete process.env.EVE_CODE_REVISION;
      else process.env.EVE_CODE_REVISION = prevCode;
      if (prevWorkflow === undefined) delete process.env.WORKFLOW_DEPLOYMENT_ID;
      else process.env.WORKFLOW_DEPLOYMENT_ID = prevWorkflow;
    }
  });
});
