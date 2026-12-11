import { describe, expect, it, vi } from "vitest";

import { createFakePrompter } from "#testing/fake-prompter.js";
import { headlessAsker, withAnswers, withPolicy } from "#setup/ask.js";
import { WriteFileExistsError } from "#setup/scaffold/files.js";

vi.mock("#setup/scaffold/index.js", () => ({
  deriveSlackConnectorSlug: vi.fn(async () => "agent"),
}));

import { prepareResendSetup, type ResendSetupDeps } from "./setup.js";
import { integrationSetupEnvironment } from "../shared/environment.js";
import { createSetupContexts } from "../shared/ui.js";

function deps(overrides: Partial<ResendSetupDeps> = {}): ResendSetupDeps {
  return {
    listDomains: vi.fn(async () => ["acme.com"]),
    pathExists: vi.fn(async () => false),
    readEnvFile: vi.fn(async () => undefined),
    ...overrides,
  };
}

function contexts(answers: Record<string, unknown> = {}, force = false) {
  return createSetupContexts({
    appRoot: "/project",
    asker: withAnswers({
      "resend-api-key": " re_key ",
      "resend-from-address": "Agent@Acme.com",
      ...answers,
    })(withPolicy("assume")(headlessAsker())),
    environment: integrationSetupEnvironment("authenticated", { kind: "unresolved" }),
    prompter: createFakePrompter().prompter,
    resolveVercelProject: vi.fn(async () => ({ orgId: "team", projectId: "project" })),
    force,
  });
}

const portable = { "resend-credentials": "portable" };

describe("Resend setup", () => {
  it("prepares Connect credentials by default and allows the sender's domain", async () => {
    const setupDeps = deps();
    await expect(prepareResendSetup(contexts().prepare, setupDeps)).resolves.toEqual({
      credentials: "connect",
      apiKey: "re_key",
      connectorSlug: "agent",
      project: { orgId: "team", projectId: "project" },
      fromAddress: "agent@acme.com",
      allowFrom: "@acme.com",
    });
    expect(setupDeps.listDomains).toHaveBeenCalledWith("re_key", undefined);
  });

  it("refuses an existing channel file before asking anything", async () => {
    const setupDeps = deps({ pathExists: vi.fn(async () => true) });
    await expect(prepareResendSetup(contexts().prepare, setupDeps)).rejects.toBeInstanceOf(
      WriteFileExistsError,
    );
    expect(setupDeps.listDomains).not.toHaveBeenCalled();
  });

  it("stops when the sending domain is not in the Resend account", async () => {
    await expect(
      prepareResendSetup(contexts({ "resend-from-address": "agent@other.dev" }).prepare, deps()),
    ).rejects.toThrow("other.dev is not a domain in this Resend account");
  });

  it("skips the Vercel project for portable credentials", async () => {
    await expect(prepareResendSetup(contexts(portable).prepare, deps())).resolves.toEqual({
      credentials: "portable",
      apiKey: "re_key",
      replaceApiKey: false,
      fromAddress: "agent@acme.com",
      allowFrom: "@acme.com",
    });
  });

  it("replaces a different RESEND_API_KEY only after confirmation", async () => {
    const setupDeps = deps({ readEnvFile: vi.fn(async () => "RESEND_API_KEY=re_old\n") });
    await expect(
      prepareResendSetup(
        contexts({ ...portable, "resend-replace-api-key": true }).prepare,
        setupDeps,
      ),
    ).resolves.toMatchObject({ replaceApiKey: true });
    await expect(
      prepareResendSetup(
        contexts({ ...portable, "resend-replace-api-key": false }).prepare,
        setupDeps,
      ),
    ).rejects.toThrow("keeps its existing RESEND_API_KEY");
  });
});
