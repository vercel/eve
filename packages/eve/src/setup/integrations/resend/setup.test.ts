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
    listDomains: vi.fn(async () => [
      { name: "acme.com", status: "verified", sending: true, receiving: true },
    ]),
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
  it("prepares Connect credentials by default and defaults allowFrom to *", async () => {
    const setupDeps = deps();
    await expect(prepareResendSetup(contexts().prepare, setupDeps)).resolves.toEqual({
      credentials: "connect",
      apiKey: "re_key",
      connectorSlug: "agent",
      project: { orgId: "team", projectId: "project" },
      fromAddress: "agent@acme.com",
      allowFrom: "*",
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

  it("stops when a domain does not have receiving enabled", async () => {
    const setupDeps = deps({
      listDomains: vi.fn(async () => [
        { name: "acme.com", status: "verified", sending: true, receiving: true },
        { name: "sendonly.com", status: "verified", sending: true, receiving: false },
      ]),
    });
    await expect(
      prepareResendSetup(
        contexts({ "resend-from-address": "agent@sendonly.com" }).prepare,
        setupDeps,
      ),
    ).rejects.toThrow("must have both sending and receiving enabled");
  });

  it("rejects an allowFrom entry missing @", async () => {
    await expect(
      prepareResendSetup(contexts({ "resend-allow-from": "acme.com" }).prepare, deps()),
    ).rejects.toThrow(/Enter an email address, a @domain/);
  });

  it("stops early with domain links when the account has no custom domains", async () => {
    const setupDeps = deps({
      listDomains: vi.fn(async () => [
        { name: "abc.resend.app", status: "verified", sending: false, receiving: true },
      ]),
    });
    await expect(prepareResendSetup(contexts().prepare, setupDeps)).rejects.toThrow(
      /no custom domains yet/,
    );
  });

  it("stops early with status details when no domain is verified for send and receive", async () => {
    const setupDeps = deps({
      listDomains: vi.fn(async () => [
        { name: "pending.com", status: "pending", sending: true, receiving: true },
        { name: "sendonly.com", status: "verified", sending: true, receiving: false },
      ]),
    });
    await expect(prepareResendSetup(contexts().prepare, setupDeps)).rejects.toThrow(
      /pending\.com \(status: pending\), sendonly\.com \(receiving disabled\)/,
    );
  });

  it("lets the user pick among multiple verified send+receive domains", async () => {
    const setupDeps = deps({
      listDomains: vi.fn(async () => [
        { name: "first.com", status: "verified", sending: true, receiving: true },
        { name: "second.com", status: "verified", sending: true, receiving: true },
      ]),
    });
    const ctx = createSetupContexts({
      appRoot: "/project",
      asker: withAnswers({
        "resend-api-key": "re_key",
        "resend-domain": "second.com",
      })(withPolicy("assume")(headlessAsker())),
      environment: integrationSetupEnvironment("authenticated", { kind: "unresolved" }),
      prompter: createFakePrompter().prompter,
      resolveVercelProject: vi.fn(async () => ({ orgId: "team", projectId: "project" })),
    });
    await expect(prepareResendSetup(ctx.prepare, setupDeps)).resolves.toMatchObject({
      fromAddress: "agent@second.com",
      allowFrom: "*",
    });
  });

  it("skips the Vercel project for portable credentials", async () => {
    await expect(prepareResendSetup(contexts(portable).prepare, deps())).resolves.toEqual({
      credentials: "portable",
      apiKey: "re_key",
      replaceApiKey: false,
      fromAddress: "agent@acme.com",
      allowFrom: "*",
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
