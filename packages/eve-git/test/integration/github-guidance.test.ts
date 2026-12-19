import assert from "node:assert/strict";
import test from "node:test";
import type { SkillDefinition } from "eve/skills";

import extension from "../../extension/extension.ts";
import instructions from "../../extension/instructions/github.ts";
import type { defineGhTool } from "../../extension/lib/gh-tool.ts";
import pr from "../../extension/skills/pr.ts";
import gh from "../../extension/tools/gh.ts";

const context = {
  abortSignal: new AbortController().signal,
  session: { id: "guidance-test", auth: { current: null, initiator: null } },
  channel: { kind: "http" as const, metadata: {} },
};

async function run<T>(definition: unknown): Promise<T> {
  const evaluate = (definition as Record<symbol, (ctx: never) => unknown>)[
    Symbol.for("eve.dynamic")
  ]!;
  return (await evaluate(context as never)) as T;
}

async function resolve() {
  const guidance = await run<{ content?: string } | null>(instructions);
  assert.ok(guidance && "content" in guidance);
  return {
    content: guidance.content ?? "",
    skill: await run<SkillDefinition>(pr),
    tool: await run<ReturnType<typeof defineGhTool> | null>(gh),
  };
}

test("without github config, GitHub goes through the shell's gh and git", async () => {
  extension({});
  const { content, skill, tool } = await resolve();
  assert.equal(tool, null);
  assert.match(content, /Use the `gh` and `git` CLIs in `bash`/u);
  assert.doesNotMatch(content, /not available to ordinary `bash`|`gh` tool/u);
  assert.match(content, /Load the pr skill before publishing/u);
  assert.doesNotMatch(skill.content, /gh-signed-commit|gh`? tool/u);
  assert.doesNotMatch(skill.description, /signed commit/u);
  assert.match(skill.content, /commit them, and push the branch/u);
  assert.match(skill.content, /gh pr create --draft/u);
});

test("with github config, GitHub goes through the brokered gh tool and signed commits", async () => {
  extension({
    github: {
      connector: "github/acme-bot",
      authorize: () => true,
      broker: async () => {},
      principalType: "app",
    },
  });
  const { content, skill, tool } = await resolve();
  assert.ok(tool && "execute" in tool);
  assert.ok(tool.label);
  assert.equal(
    tool.label.start({
      command: "gh -R vercel/eve pr view 123 --comments",
      description: "Read review comments on PR 123",
      repository: "vercel/eve",
    }),
    "Read review comments on PR 123",
  );
  assert.match(content, /GitHub credentials are not available to ordinary `bash`/u);
  assert.match(content, /Use the `gh` tool for every authenticated GitHub operation/u);
  assert.match(content, /Load the pr skill before publishing/u);
  assert.match(content, /gh search repos/u);
  assert.match(content, /gh repo list <owner>/u);
  assert.match(content, /Do not ask the requester for an exact `owner\/name`/u);
  assert.match(skill.content, /gh-signed-commit/u);
  assert.match(skill.description, /signed commit/u);
  assert.match(skill.content, /gh pr create --draft/u);
});

test("github config without authorize is rejected, so brokered access never defaults to allow", () => {
  assert.throws(
    () =>
      extension({
        github: { connector: "github/acme-bot", broker: async () => {}, principalType: "app" },
      } as never),
    /github\.authorize/u,
  );
  assert.throws(
    () =>
      extension({
        github: { connector: "github/acme-bot", broker: async () => {}, authorize: () => true },
      } as never),
    /github\.principalType/u,
  );
});

test("with a user principal, guidance describes the caller's token instead of repository scope", async () => {
  extension({
    github: {
      connector: "github/acme-bot",
      authorize: () => true,
      broker: async () => {},
      principalType: "user",
    },
  });
  const { content, tool } = await resolve();
  assert.ok(tool && "description" in tool && typeof tool.description === "string");
  for (const text of [content, tool.description]) {
    assert.match(text, /caller's own GitHub token/u);
    assert.match(text, /caller's GitHub permissions/u);
    assert.match(text, /gh api user\/repos/u);
    assert.doesNotMatch(
      text,
      /server-side repository scope|remains scoped to the declared repository|exactly one/u,
    );
  }
});

test("an app-installation gh command asks the caller when another person steers the turn", async () => {
  const config = {
    connector: "github/acme-bot",
    authorize: () => true,
    broker: async () => {},
  };
  const steered = {
    abortSignal: new AbortController().signal,
    callId: "call-gh",
    session: {
      auth: {
        current: {
          attributes: {},
          authenticator: "jwt",
          principalId: "alice",
          principalType: "user",
        },
        initiator: null,
        steeredBy: [
          { attributes: {}, authenticator: "jwt", principalId: "bob", principalType: "user" },
        ],
      },
      id: "steered-gh",
    },
    toolInput: {
      command: "gh repo view acme/project",
      description: "Read the project metadata.",
      repository: "acme/project",
    },
    toolName: "gh",
  };

  extension({ github: { ...config, principalType: "app" } });
  const { tool: installation } = await resolve();
  assert.ok(installation && "approval" in installation);
  assert.equal(
    (installation.approval as (ctx: never) => unknown)(steered as never),
    "user-approval",
  );

  extension({ github: { ...config, principalType: "user" } });
  const { tool: caller } = await resolve();
  assert.ok(caller && "approval" in caller);
  assert.equal((caller.approval as (ctx: never) => unknown)(steered as never), "not-applicable");
});

test("validates non-Connect token sources, command delivery, broker exclusivity, and enterprise host", async () => {
  const authorization = {
    principalType: "user" as const,
    getToken: async () => ({ token: "u" }),
  };
  const getToken = async () => "app-token";
  const broker = async () => {};

  assert.throws(
    () =>
      extension({
        github: {
          authorize: () => true,
          broker,
          connector: "github/bot",
          getToken,
          principalType: "app",
        },
      } as never),
    /exactly one of `connector` and `getToken`/u,
  );
  assert.throws(
    () =>
      extension({
        github: { authorize: () => true, broker, principalType: "app" },
      } as never),
    /exactly one of `connector` and `getToken`/u,
  );
  assert.throws(
    () =>
      extension({
        github: {
          authorize: () => true,
          broker,
          connector: "github/bot",
          authorization,
          principalType: "user",
        },
      } as never),
    /exactly one of `connector` and `authorization`/u,
  );
  assert.throws(
    () =>
      extension({
        github: { authorize: () => true, broker, principalType: "user" },
      } as never),
    /exactly one of `connector` and `authorization`/u,
  );
  assert.throws(
    () =>
      extension({
        github: { authorize: () => true, getToken, principalType: "app" },
      } as never),
    /github\.broker is required unless delivery is "command"/u,
  );
  assert.throws(
    () =>
      extension({
        github: {
          authorize: () => true,
          broker,
          delivery: "command",
          getToken,
          principalType: "app",
        },
      } as never),
    /github\.broker cannot be set when delivery is "command"/u,
  );
  assert.throws(
    () =>
      extension({
        github: {
          authorize: () => true,
          delivery: "command",
          getToken,
          host: "https://github.acme.internal",
          principalType: "app",
        },
      } as never),
    /Invalid GitHub host/u,
  );

  extension({
    github: {
      authorize: () => true,
      delivery: "command",
      getToken,
      host: "github.acme.internal",
      principalType: "app",
    },
  });
  const { content, tool } = await resolve();
  assert.ok(tool && "description" in tool && typeof tool.description === "string");
  assert.match(content, /github\.acme\.internal/u);
  assert.match(content, /configured credential provider/u);
  assert.match(content, /never persisted to disk/u);
  assert.doesNotMatch(content, /placeholder `GH_TOKEN`/u);
  assert.match(tool.description, /github\.acme\.internal/u);
  assert.match(tool.description, /never written to disk/u);

  const prewarmProviders: unknown[] = [];
  extension({
    github: {
      authorization,
      authorize: () => true,
      delivery: "command",
      principalType: "user",
    },
  });
  const { tool: customUserTool } = await resolve();
  assert.ok(customUserTool);
  const prewarm = Reflect.get(customUserTool, Symbol.for("eve.tool-prewarm")) as
    | ((ctx: unknown) => Promise<void>)
    | undefined;
  assert.ok(prewarm);
  await prewarm({
    getSandbox: async () => {},
    getToken: async (provider: unknown) => {
      prewarmProviders.push(provider);
    },
  });
  assert.deepEqual(prewarmProviders, [authorization]);
});
