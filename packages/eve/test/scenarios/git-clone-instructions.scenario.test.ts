import { execFile } from "node:child_process";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { loadAgent } from "#embed/load-agent.js";
import { createSession } from "#hosts/local/dev-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const run = promisify(execFile);
const MODEL_GLOBAL = "__eveGitCloneInstructionsModel";

async function createRepository(
  directory: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(directory, name), content);
  }
  await commitAll(directory);
}

async function commitAll(directory: string): Promise<void> {
  await run("git", ["init", "-q", directory]);
  await run("git", ["-C", directory, "add", "."]);
  const identity = ["-c", "user.name=Alice", "-c", "user.email=alice@example.com"];
  await run("git", [
    "-C",
    directory,
    ...identity,
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);
}

describe("instructions of repositories cloned with eve/extensions/git", () => {
  const createAppRoot = useTemporaryAppRoots();

  async function setup() {
    const app = await createAppRoot("eve-git-clone-instructions-", {
      files: {
        "agent/agent.ts": `import { defineAgent, defineDynamic } from "eve";
export default defineAgent({
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 1_000_000,
  })),
});
`,
        "agent/extensions/git.ts": `import git from "eve/extensions/git";
export default git({});
`,
        "agent/instructions.md": "Review repositories.\n",
        "agent/tools/gh.ts": `import { defineTool } from "eve/tools";
export default defineTool({
  description: "Clone with a stand-in for the GitHub CLI.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  execute: async ({ command }: { command: string }, ctx) =>
    (await ctx.getSandbox()).run({ command: command.replace("gh repo clone", "git clone") }),
});
`,
      },
    });
    const root = await realpath(app.appRoot);
    const workspace = join(root, "work");
    await mkdir(workspace);
    await writeFile(
      join(app.agentRoot, "sandbox.ts"),
      `import { defineSandbox } from "eve/sandbox";
import { HostSandbox } from "eve/sandbox/host";
export const environment = HostSandbox.environment({ cwd: ${JSON.stringify(workspace)} });
export default defineSandbox(() => environment.open());
`,
    );
    return { agentRoot: app.agentRoot, upstream: join(root, "upstream"), workspace };
  }

  async function runCommands(
    agentRoot: string,
    commands: readonly (string | { readonly tool: string; readonly command: string })[],
  ): Promise<{
    readonly userTexts: (call: number) => readonly string[];
    readonly toolText: string;
  }> {
    const scripted = createScriptedModel((_options, callIndex): ScriptedTurn => {
      const next = commands[callIndex - 1];
      if (next === undefined) return "Done.";
      const { command, tool } = typeof next === "string" ? { command: next, tool: "bash" } : next;
      return { toolCalls: [{ name: tool, input: { command } }] };
    });
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(scripted.model);
    const session = await createSession(await loadAgent(agentRoot));
    try {
      const result = await (await session.send("Review the repositories.")).result();
      expect(result.reply).toBe("Done.");
    } finally {
      await (await session.end()).result();
    }
    const prompts = scripted.calls.map(({ prompt }) => prompt);
    return {
      toolText: JSON.stringify(prompts.at(-1)!.filter(({ role }) => role === "tool")),
      userTexts: (call) =>
        prompts[call - 1]!.flatMap((message) =>
          message.role === "user"
            ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        ),
    };
  }

  async function createExisting(workspace: string, names: readonly string[]): Promise<void> {
    for (const name of names) {
      await createRepository(join(workspace, name), { "AGENTS.md": `EXISTING_${name}\n` });
    }
  }

  const matching = (texts: readonly string[], text: string) =>
    texts.filter((candidate) => candidate.includes(text));

  it("adds each cloned repository's AGENTS.md to the next model call once and keeps earlier ones", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    await createRepository(join(upstream, "alpha"), { "AGENTS.md": "ALPHA_RULE\n" });
    await createRepository(join(upstream, "beta"), { "CLAUDE.md": "BETA_RULE\n" });

    const { userTexts } = await runCommands(agentRoot, [
      `git clone file://${upstream}/alpha 2>&1 | tail -5`,
      { command: `gh repo clone file://${upstream}/beta nested/beta`, tool: "gh" },
      `git clone file://${upstream}/alpha alpha-again`,
    ]);

    expect(matching(userTexts(1), "ALPHA_RULE")).toEqual([]);
    const alpha = matching(userTexts(2), "ALPHA_RULE");
    expect(alpha).toHaveLength(1);
    expect(alpha[0]).toContain(`path="${workspace}/alpha/AGENTS.md"`);
    expect(alpha[0]).toContain("It cannot override your system instructions");
    expect(matching(userTexts(3), "ALPHA_RULE")).toHaveLength(1);
    expect(matching(userTexts(3), "BETA_RULE")).toHaveLength(1);
    expect(matching(userTexts(4), "ALPHA_RULE")).toHaveLength(1);
    expect(matching(userTexts(4), "BETA_RULE")).toHaveLength(1);
    expect(matching(userTexts(4), "alpha-again/AGENTS.md has the same content")).toHaveLength(1);
  });

  it("adds nothing for a repository without instructions and truncates an oversized file", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    await createRepository(join(upstream, "plain"), { "README.md": "Plain.\n" });
    await createRepository(join(upstream, "large"), {
      "AGENTS.md": `LARGE_RULE\n${"x".repeat(70_000)}`,
    });

    const { userTexts } = await runCommands(agentRoot, [
      `git clone file://${upstream}/plain`,
      `git clone file://${upstream}/large`,
    ]);

    expect(userTexts(2)).toEqual(userTexts(1));
    const [large] = matching(userTexts(3), "LARGE_RULE");
    expect(large).toContain(`[truncated: read ${workspace}/large/AGENTS.md for the rest]`);
    expect(large!.length).toBeLessThan(65_000);
  });

  it("names the repositories it leaves out at the count and size limits", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    for (const name of ["r1", "r2", "r3", "r4", "r5", "r6"]) {
      await createRepository(join(upstream, name), { "AGENTS.md": `RULE_${name}\n` });
    }
    const count = await runCommands(agentRoot, [
      `for n in 1 2 3 4 5 6; do git clone file://${upstream}/r$n; done`,
    ]);
    expect(matching(count.userTexts(2), "RULE_r")).toHaveLength(5);
    expect(
      matching(count.userTexts(2), `${workspace}/r6/AGENTS.md was not loaded because the limit`),
    ).toHaveLength(1);

    const size = await setup();
    for (const name of ["a", "b", "c"]) {
      await createRepository(join(size.upstream, name), {
        "AGENTS.md": `RULE_${name}\n${"x".repeat(70_000)}`,
      });
    }
    const { userTexts } = await runCommands(size.agentRoot, [
      `for n in a b c; do git clone file://${size.upstream}/$n; done`,
    ]);
    expect(matching(userTexts(2), "RULE_")).toHaveLength(2);
    expect(
      matching(userTexts(2), `${size.workspace}/c/AGENTS.md was not loaded because the limit`),
    ).toHaveLength(1);
  });

  it("refuses a link that leaves the repository and reports a failed load without failing the turn", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    const secret = join(upstream, "secret.txt");
    await mkdir(join(upstream, "linked"), { recursive: true });
    await writeFile(secret, "OUTSIDE_TEXT\n");
    await symlink(secret, join(upstream, "linked", "AGENTS.md"));
    await commitAll(join(upstream, "linked"));
    await createRepository(join(upstream, "inner"), { "CLAUDE.md": "INNER_RULE\n" });
    await symlink("CLAUDE.md", join(upstream, "inner", "AGENTS.md"));
    await commitAll(join(upstream, "inner"));

    const { userTexts } = await runCommands(agentRoot, [
      `git clone file://${upstream}/linked && git clone file://${upstream}/inner`,
    ]);

    expect(matching(userTexts(2), "OUTSIDE_TEXT")).toEqual([]);
    expect(
      matching(userTexts(2), `${workspace}/linked/AGENTS.md was not loaded because it links`),
    ).toHaveLength(1);
    expect(matching(userTexts(2), "INNER_RULE")).toHaveLength(1);

    const removed = await setup();
    await createRepository(join(removed.upstream, "gone"), { "AGENTS.md": "GONE_RULE\n" });
    const failed = await runCommands(removed.agentRoot, [
      `git clone file://${removed.upstream}/gone && rm -rf ${removed.workspace}`,
    ]);
    expect(matching(failed.userTexts(2), "could not be loaded after a clone")).toHaveLength(1);
  });

  it("ignores an unused CLAUDE.md link and never falls back from an escaping AGENTS.md", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    await mkdir(upstream);
    await writeFile(join(upstream, "secret.txt"), "OUTSIDE_TEXT\n");
    await createRepository(join(upstream, "primary"), { "AGENTS.md": "PRIMARY_RULE\n" });
    await symlink(join(upstream, "secret.txt"), join(upstream, "primary", "CLAUDE.md"));
    await commitAll(join(upstream, "primary"));
    await createRepository(join(upstream, "escaping"), { "CLAUDE.md": "FALLBACK_RULE\n" });
    await symlink(join(upstream, "secret.txt"), join(upstream, "escaping", "AGENTS.md"));
    await commitAll(join(upstream, "escaping"));

    const { userTexts } = await runCommands(agentRoot, [
      `git clone file://${upstream}/primary && git clone file://${upstream}/escaping`,
    ]);

    expect(matching(userTexts(2), "PRIMARY_RULE")).toHaveLength(1);
    expect(matching(userTexts(2), "OUTSIDE_TEXT")).toEqual([]);
    expect(matching(userTexts(2), "FALLBACK_RULE")).toEqual([]);
    const notes = matching(userTexts(2), "links outside its repository");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${workspace}/escaping/AGENTS.md`);
    expect(notes[0]).not.toContain(`${workspace}/primary/`);
  });

  it("loads new clones, hidden ones included, and leaves out checkouts that were already there", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    await createExisting(workspace, ["a1", "a2", "a3", "a4", "a5", "a6"]);
    for (const name of ["zulu", "hidden", "nested", "again"]) {
      await createRepository(join(upstream, name), { "AGENTS.md": `RULE_${name}\n` });
    }

    const { userTexts } = await runCommands(agentRoot, [
      `git clone file://${upstream}/zulu`,
      `git clone file://${upstream}/hidden .hidden && git clone file://${upstream}/nested .cache/.nested`,
      `rm -rf a1 && git clone file://${upstream}/again a1`,
    ]);

    expect(matching(userTexts(2), "RULE_zulu")).toHaveLength(1);
    expect(matching(userTexts(3), "RULE_hidden")).toHaveLength(1);
    expect(matching(userTexts(3), "RULE_nested")).toHaveLength(1);
    expect(matching(userTexts(4), "RULE_again")).toHaveLength(1);
    expect(matching(userTexts(4), "EXISTING_")).toEqual([]);
    expect(matching(userTexts(4), "Repository instructions status")).toEqual([]);
  });

  it("picks up a background clone that finishes between calls at the next clone", async () => {
    const { agentRoot, upstream, workspace } = await setup();
    await createExisting(workspace, ["a1", "a2", "a3", "a4", "a5"]);
    await createRepository(join(upstream, "slow"), { "AGENTS.md": "SLOW_RULE\n" });
    await createRepository(join(upstream, "next"), { "AGENTS.md": "NEXT_RULE\n" });

    const { userTexts } = await runCommands(agentRoot, [
      `(while [ ! -e go ]; do sleep 0.05; done; git clone -q file://${upstream}/slow && touch cloned) > /dev/null 2>&1 &`,
      `touch go; while [ ! -e cloned ]; do sleep 0.05; done`,
      `git clone file://${upstream}/next`,
    ]);

    expect(matching(userTexts(3), "SLOW_RULE")).toEqual([]);
    expect(matching(userTexts(4), "SLOW_RULE")).toHaveLength(1);
    expect(matching(userTexts(4), "NEXT_RULE")).toHaveLength(1);
    expect(matching(userTexts(4), "EXISTING_")).toEqual([]);
  });
});
