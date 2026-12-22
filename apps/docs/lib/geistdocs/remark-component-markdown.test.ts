import { createProcessor } from "@mdx-js/mdx";
import { toMarkdown, type Options } from "mdast-util-to-markdown";
import { describe, expect, it } from "vitest";
import config from "../../source.config";
import { remarkComponentMarkdown } from "./remark-component-markdown";

async function configuredProcessor() {
  const options =
    typeof config.mdxOptions === "function" ? await config.mdxOptions() : config.mdxOptions;
  const rawPlugins = options?.remarkPlugins;
  const plugins = typeof rawPlugins === "function" ? rawPlugins([]) : rawPlugins;
  if (!Array.isArray(plugins)) throw new Error("Expected configured remark plugins");
  return createProcessor({ remarkPlugins: plugins });
}

describe("component Markdown export", () => {
  it("expands the runtime diagram without changing HTML or component examples", async () => {
    const processor = await configuredProcessor();
    const source = [
      "## Agent loop and sandbox",
      "",
      "<AgentRuntimeDiagram />",
      "",
      "<Callout>Keep this content.</Callout>",
      "",
      '<EveBenchmark dataset="deepswe-lean" />',
      "",
      "```mdx",
      "<AgentRuntimeDiagram />",
      "```",
    ].join("\n");
    const tree = processor.parse(source);
    const markdown = toMarkdown(tree, {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain("**Trusted app runtime** — Full Node.js access and credentials");
    expect(markdown).toContain("**Agent loop** — Durable workflow, model calls, and orchestration");
    expect(markdown).toContain("`agent/agent.ts`");
    expect(markdown).toContain("`agent/instructions.md`");
    expect(markdown).toContain("**Runtime code** — Tools, hooks, instrumentation, and connections");
    expect(markdown).toContain("`agent/tools/**`");
    expect(markdown).toContain("`agent/hooks/**`");
    expect(markdown).toContain("`agent/instrumentation/**`");
    expect(markdown).toContain("`agent/connections/**`");
    expect(markdown).toContain(
      "**Secrets and credentials** — Provider keys, tool secrets, and MCP/OpenAPI auth stay here",
    );
    expect(markdown).toContain("`ctx.getSandbox()`");
    expect(markdown).toContain(
      "**Isolated sandbox** — Filesystem and processes without app secrets",
    );
    expect(markdown).toContain("**Skills** — Materialized for the agent");
    expect(markdown).toContain("`$HOME/.agents/skills`");
    expect(markdown).toContain("`from agent/skills/**`");
    expect(markdown).toContain(
      "**Sandbox operations** — Shell commands, file access, scripts, and servers",
    );
    expect(markdown).toContain("**Workspace** — Persistent per-session files");
    expect(markdown).toContain("`/workspace`");
    expect(markdown).toContain("`from agent/sandbox/workspace/**`");
    expect(markdown).toContain(
      "| Harness | Tier | Resolved | 95% interval | pass@3 / pass^3 | Latency (p50 / p90) | Tokens (in / out) | Cache hit | Step 1 prompt | Steps / tools | Cost |",
    );
    expect(markdown).toContain("<Callout>");
    expect(markdown).toContain("Keep this content.");
    expect(markdown).toContain("</Callout>");
    expect(markdown).toContain("```mdx\n<AgentRuntimeDiagram />\n```");
    expect(markdown.match(/<AgentRuntimeDiagram \/>/g)).toHaveLength(1);

    expect(tree.children).toContainEqual(
      expect.objectContaining({ type: "mdxJsxFlowElement", name: "AgentRuntimeDiagram" }),
    );
  });

  it("exports the ambient listening checks and their continuation paths in order", async () => {
    const processor = await configuredProcessor();
    const tree = processor.parse("<AmbientListeningFlow />");
    const markdown = toMarkdown(tree, {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain(
      "1. **Route the message** (`onMessage`): Followed thread or watched channel?",
    );
    expect(markdown).toContain("- No: Ignore. No model call.");
    expect(markdown).toContain(
      "2. **Screen for relevance** (`decide`): Clearly not for the agent?",
    );
    expect(markdown).toContain("- Yes: Skip. No agent turn.");
    expect(markdown).toContain("- No, unsure, or filter error: continue.");
    expect(markdown).toContain('3. **Let the agent decide** (`status: "deferred"`)');
    expect(markdown).toContain("- Reply warranted: Answer in the thread. Visible reply.");
    expect(markdown).toContain("- Otherwise: `no_reply`. Silent end to the turn.");
    expect(markdown).not.toContain("<AmbientListeningFlow");
  });

  it("exports the software factory architecture diagrams as Markdown", async () => {
    const processor = await configuredProcessor();
    const source = [
      "<VercelCloudArchitectureDiagram />",
      "",
      "<SelfHostedArchitectureDiagram />",
    ].join("\n");
    const markdown = toMarkdown(processor.parse(source), {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain("**AI Gateway**");
    expect(markdown).toContain("**Agent Runs**");
    expect(markdown).toContain("**Board (BYO Backend)**");
    expect(markdown).toContain("**Postgres World**");
    expect(markdown).not.toContain("<VercelCloudArchitectureDiagram");
    expect(markdown).not.toContain("<SelfHostedArchitectureDiagram");
  });

  it("renders use case cards as Markdown lists with their titles and links", async () => {
    const processor = await configuredProcessor();
    const source = [
      "<UseCaseSummaries>",
      '  <UseCaseSummary audience="For your team" title="Business agents" href="#business-agents" channels={["slack"]}>',
      "    Automate a company function.",
      "  </UseCaseSummary>",
      "</UseCaseSummaries>",
      "",
      "<TemplateCards columns={1}>",
      '  <TemplateCard title="Board factory" template="eve-board-factory-template">',
      "    An eve agent on Vercel Board.",
      "  </TemplateCard>",
      "</TemplateCards>",
      "",
      "<TemplateCards>",
      '  <TemplateCard title="iMessage agent" template="openinstinct-eve-template" label="iMessage">',
      "    A multi-tenant iMessage service.",
      "  </TemplateCard>",
      "</TemplateCards>",
      "",
      "<Capabilities>",
      '  <Capability icon="channels" title="Meet employees where they work" href="/docs/channels/overview" link="Channels">',
      "    One agent serves Slack and",
      "    your own web apps.",
      "  </Capability>",
      "</Capabilities>",
    ].join("\n");
    const markdown = toMarkdown(processor.parse(source), {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain(
      "- **[Business agents](#business-agents)** (For your team): Automate a company function.",
    );
    expect(markdown).toContain(
      "- **Board factory**: An eve agent on Vercel Board. See the [Board Factory template](https://github.com/vercel/eve/tree/main/apps/templates/eve-board-factory-template).",
    );
    expect(markdown).toContain(
      "- **iMessage agent**: A multi-tenant iMessage service. See the [iMessage template](https://github.com/Merit-Systems/OpenInstinct/tree/main).",
    );
    expect(markdown).toContain(
      "- **Meet employees where they work**: One agent serves Slack and your own web apps. See [Channels](/docs/channels/overview).",
    );
    expect(markdown).not.toMatch(/<(UseCase|Template|Capabilit)/);
  });

  it.each(["<EveBenchmark />", '<EveBenchmark dataset={"example"} />'])(
    "rejects unsupported EveBenchmark dataset attributes: %s",
    (source) => {
      const processor = createProcessor({ remarkPlugins: [remarkComponentMarkdown] });
      const tree = processor.parse(source);
      expect(() =>
        toMarkdown(tree, {
          extensions: (processor.data() as { toMarkdownExtensions?: Options[] })
            .toMarkdownExtensions,
        }),
      ).toThrow("EveBenchmark Markdown export requires a literal dataset string.");
    },
  );

  it("exports EveBenchmark results without changing HTML components or fenced examples", async () => {
    const processor = await configuredProcessor();
    const tree = processor.parse(
      [
        '<EveBenchmark dataset="deepswe-lean" />',
        "",
        "<EveBenchmark",
        '  className="wide"',
        "  dataset='not-published'",
        "/>",
        "",
        "<Callout>Keep this content.</Callout>",
        "",
        "```mdx",
        '<EveBenchmark dataset="deepswe-lean" />',
        "```",
      ].join("\n"),
    );
    const markdown = toMarkdown(tree, {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain(
      "| Harness | Tier | Resolved | 95% interval | pass@3 / pass^3 | Latency (p50 / p90) | Tokens (in / out) | Cache hit | Step 1 prompt | Steps / tools | Cost |",
    );
    expect(markdown).toContain("No published not-published results yet.");
    expect(markdown).toContain("<Callout>Keep this content.</Callout>");
    expect(markdown).toContain('```mdx\n<EveBenchmark dataset="deepswe-lean" />\n```');
    expect(markdown.match(/<EveBenchmark/g)).toHaveLength(1);
    expect(
      tree.children.filter(
        (node) => node.type === "mdxJsxFlowElement" && node.name === "EveBenchmark",
      ),
    ).toHaveLength(2);
  });

  it("exports code mode interactive components as readable Markdown without raw JSX", async () => {
    const processor = await configuredProcessor();
    const source = [
      "<CodeModeLoopCompare />",
      "",
      "<CodeModeLifecycleExplorer />",
      "",
      "<CodeModeHarnessMatrix />",
      "",
      "```mdx",
      "<CodeModeLoopCompare />",
      "```",
    ].join("\n");
    const tree = processor.parse(source);
    const markdown = toMarkdown(tree, {
      extensions: (processor.data() as { toMarkdownExtensions?: Options[] }).toMarkdownExtensions,
    });

    expect(markdown).toContain("**Release readiness**");
    expect(markdown).toContain("**Batched Promise.all**");
    expect(markdown).toContain("```js");
    expect(markdown).toContain("| Feature | Standard loop | Stateless runner | eve code mode |");
    expect(markdown).toContain("```mdx\n<CodeModeLoopCompare />\n```");
    expect(markdown.match(/<CodeMode/g)).toHaveLength(1);
    expect(
      tree.children.filter(
        (node) => node.type === "mdxJsxFlowElement" && node.name?.startsWith("CodeMode"),
      ),
    ).toHaveLength(3);
  });
});
