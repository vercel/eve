import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  buildConnectionInstall,
  buildConnectionSetup,
  renderConnectionVariants,
} from "./connection-setup";
import { getIntegration } from "./data";
import { integrationMarkdown } from "./discovery";
import brightdataConnection from "../../registry/connections/brightdata";
import attioConnection from "../../registry/connections/attio";
import cloudflareConnection from "../../registry/connections/cloudflare";
import firefliesConnection from "../../registry/connections/fireflies";
import flyConnection from "../../registry/connections/fly";
import gitlabConnection from "../../registry/connections/gitlab";
import inkboxConnection from "../../registry/connections/inkbox";
import incidentIoConnection from "../../registry/connections/incident-io";
import jiraConnection from "../../registry/connections/jira";
import parallelConnection from "../../registry/connections/parallel";
import resendConnection from "../../registry/connections/resend";
import sentConnection from "../../registry/connections/sent";
import shopConnection from "../../registry/connections/shop";
import tinyfish from "../../registry/connections/tinyfish";

// Connect's runtime pulls in channel auth; these tests exercise only the authored approval policy.
vi.mock("@vercel/connect/eve", () => ({
  connect: () => ({ getToken: async () => ({ token: "" }) }),
}));

describe("Browser Use connection setup", () => {
  it("generates server-side header authentication without Connect", () => {
    const integration = getIntegration("browser-use")!;
    const setup = buildConnectionSetup(integration);
    const quickStart = setup.variants["mcp:apiKey"];

    expect(quickStart).toContain('"x-browser-use-api-key": process.env.BROWSER_USE_API_KEY!');
    expect(quickStart).not.toContain("@vercel/connect");
    expect(buildConnectionInstall(integration)).toContain("eve add connection/browser-use");
    expect(renderConnectionVariants(setup, setup.configureVariants)).toContain(
      "BROWSER_USE_API_KEY=your_api_key",
    );
  });

  it("keeps Connect setup for OAuth connections", () => {
    const integration = getIntegration("linear")!;
    const quickStart = buildConnectionSetup(integration).variants["mcp:user"];

    expect(quickStart).toContain("@vercel/connect/eve");
    expect(buildConnectionInstall(integration)).toContain("eve add connection/linear");
  });
});

describe("Firecrawl connection setup", () => {
  it("renders bearer authentication for cost-sensitive tools", () => {
    const integration = getIntegration("firecrawl")!;

    expect(integration.quickStart).toContain(
      "Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY!}`",
    );
    expect(buildConnectionInstall(integration)).toContain("eve add connection/firecrawl");
  });

  it("shows the installed connection file in the gallery", () => {
    const source = readFileSync(
      new URL("../../registry/connections/firecrawl.ts", import.meta.url),
      "utf8",
    );

    expect(getIntegration("firecrawl")!.quickStart).toContain(source.trim());
  });
});

describe("Context7 connection setup", () => {
  it("shows the installed connection file with its tool allowlist in the gallery", () => {
    const source = readFileSync(
      new URL("../../registry/connections/context7.ts", import.meta.url),
      "utf8",
    );
    const quickStart = getIntegration("context7")!.quickStart!;

    expect(quickStart).toContain(source.trim());
    expect(quickStart).toContain('tools: { allow: ["resolve-library-id", "query-docs"] }');
  });
});

describe("Parallel connection setup", () => {
  it("installs with an API key instead of Connect, matches the installed file, and limits tools to search and fetch", () => {
    const integration = getIntegration("parallel")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/parallel.ts", import.meta.url),
      "utf8",
    );

    expect(buildConnectionInstall(integration)).toContain("eve add connection/parallel");
    expect(markdown).not.toContain("vercel connect create");
    expect(integration.quickStart).toContain(source.trim());
    expect(parallelConnection.url).toBe("https://mcp.parallel.ai/mcp?tools=web_search,web_fetch");
    expect(parallelConnection.tools).toEqual({ allow: ["web_search", "web_fetch"] });
  });

  it("sends PARALLEL_API_KEY as the bearer token and falls back to the free tier without one", async () => {
    try {
      vi.stubEnv("PARALLEL_API_KEY", "");
      vi.resetModules();
      const anonymous = (await import("../../registry/connections/parallel")).default;
      expect(anonymous.auth).toBeUndefined();

      vi.stubEnv("PARALLEL_API_KEY", "test-parallel-key");
      vi.resetModules();
      const keyed = (await import("../../registry/connections/parallel")).default;
      const auth = keyed.auth as { getToken: () => Promise<{ token: string }> };
      await expect(auth.getToken()).resolves.toEqual({ token: "test-parallel-key" });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("Bright Data connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and limits tools to search and fetch", () => {
    const integration = getIntegration("brightdata")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/brightdata.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/brightdata");
    expect(markdown).toContain(
      "vercel connect create brightdata --name brightdata --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());
    expect(brightdataConnection.tools).toEqual({ allow: ["search_engine", "web_fetch"] });
  });
});

describe("Stacktree connection setup", () => {
  it("keeps the installed approval and Bearer authorization policy in the gallery", () => {
    const integration = getIntegration("stacktree")!;
    const quickStart = integration.quickStart!;

    expect(quickStart).toContain("authorization: `Bearer ${process.env.STACKTREE_API_KEY!}`");
    expect(quickStart).toContain('import { always } from "eve/tools/approval"');
    expect(quickStart).toContain("approval: always()");
  });
});

describe("Cloudflare connection setup", () => {
  it("registers the API MCP server, matches the installed file, and gates execute", () => {
    const integration = getIntegration("cloudflare")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/cloudflare.ts", import.meta.url),
      "utf8",
    );
    const policy = cloudflareConnection.approval;

    expect(markdown).toContain("eve add connection/cloudflare");
    expect(markdown).toContain("vercel connect create mcp.cloudflare.com/mcp --name cloudflare");
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("Cloudflare must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of ["search", "docs", "whoami", "cloudflare__search"]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of ["execute", "submit_feedback", "cloudflare__future_tool"]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Agentcard connection setup", () => {
  it("uses the standard connector name for the native Vercel Connect service", () => {
    const integration = getIntegration("agentcard")!;
    const setup = buildConnectionSetup(integration);
    const quickStart = setup.variants["mcp:user"];

    expect(quickStart).toContain("Agentcard: the agent's wallet.");
    expect(quickStart).toContain('auth: connect("agentcard")');
    expect(quickStart).not.toContain("AGENTCARD_CONNECTOR");
    expect(setup.configureVariants["mcp:user"]).toContain("vercel connect create agentcard");
    expect(setup.configureVariants["mcp:user"]).not.toContain("--name");
  });
});

describe("TinyFish connection setup", () => {
  it("keeps the gallery quick start and registry approval policy aligned", () => {
    const integration = getIntegration("tinyfish")!;
    const setup = buildConnectionSetup(integration);
    const quickStart = setup.variants["mcp:user"];
    const policy = tinyfish.approval;

    expect(quickStart).toContain('url: "https://agent.tinyfish.ai/mcp"');
    expect(quickStart).toContain('auth: connect("tinyfish")');
    expect(setup.configureVariants["mcp:user"]).toContain("vercel connect create tinyfish");
    expect(integration.quickStart).toContain("const READ_ONLY_TOOLS = new Set([");
    expect(integration.quickStart).toContain("approval: ({ toolName }) =>");
    expect(integrationMarkdown(integration)).toContain("requires approval for browser automation");
    expect(integrationMarkdown(integration)).toContain("fail-closed policy");

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("TinyFish must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "search",
      "fetch_content",
      "tinyfish__search",
      "tinyfish__fetch_content",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "run_web_automation",
      "create_browser_session",
      "top_up_wallet",
      "cancel_monitor",
      "tinyfish__future_tool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Attio connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and gates CRM writes", () => {
    const integration = getIntegration("attio")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/attio.ts", import.meta.url),
      "utf8",
    );
    const policy = attioConnection.approval;

    expect(markdown).toContain("eve add connection/attio");
    expect(markdown).toContain("vercel connect create attio --name attio --connection-method mcp");
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("Attio must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "search-records",
      "list-records",
      "get-records-by-ids",
      "semantic-search-notes",
      "run-basic-report",
      "query-particle-sql",
      "attio__whoami",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "create-record",
      "upsert-record",
      "update-record",
      "merge-records",
      "add-record-to-list",
      "delete-view",
      "create-note",
      "delete-task",
      "attio__future-tool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Context connection setup", () => {
  it("keeps the connector UID separate from its creation arguments", () => {
    const integration = getIntegration("context")!;
    const setup = buildConnectionSetup(integration);

    expect(setup.variants["mcp:user"]).toContain('auth: connect("context")');
    expect(setup.configureVariants["mcp:user"]).toContain(
      "vercel connect create mcp.context.dev --name context",
    );
  });
});

describe("Resend connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and gates sends and account changes", () => {
    const integration = getIntegration("resend")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/resend.ts", import.meta.url),
      "utf8",
    );
    const policy = resendConnection.approval;

    expect(markdown).toContain("eve add connection/resend");
    expect(markdown).toContain(
      "vercel connect create resend --name resend --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("Resend must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "list-emails",
      "get-email",
      "list-received-emails",
      "search-inbox-threads",
      "list-domains",
      "resend__get-usage",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "send-email",
      "send-batch-emails",
      "send-broadcast",
      "reply-to-inbox-thread-email",
      "create-api-key",
      "remove-domain",
      "update-webhook",
      "resend__future-tool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("FLORA connection setup", () => {
  it("uses the published MCP URL, Connect connector name, and approval gate", () => {
    const integration = getIntegration("flora")!;
    const setup = buildConnectionSetup(integration);

    expect(setup.variants["mcp:user"]).toContain('url: "https://agents.flora.ai/mcp"');
    expect(setup.variants["mcp:user"]).toContain('auth: connect("agents.flora.ai/flora")');
    expect(setup.configureVariants["mcp:user"]).toContain(
      "vercel connect create agents.flora.ai/mcp --name flora",
    );
    expect(integrationMarkdown(integration)).toContain("approval: always()");
  });

  it("shows the installed connection file in the gallery", () => {
    const source = readFileSync(
      new URL("../../registry/connections/flora.ts", import.meta.url),
      "utf8",
    );

    expect(getIntegration("flora")!.quickStart).toContain(source.trim());
  });
});

describe("Sent connection setup", () => {
  it("preserves the installed tool boundary in the gallery setup", () => {
    const integration = getIntegration("sent")!;
    const setup = buildConnectionSetup(integration);
    const quickStart = integration.quickStart!;

    expect(setup.authModes).toEqual(["user"]);
    expect(setup.variants["mcp:user"]).toContain('url: "https://mcp.sent.dm/mcp"');
    expect(setup.variants["mcp:user"]).toContain('auth: connect("sent")');
    expect(setup.configureVariants["mcp:user"]).toContain(
      "vercel connect create mcp.sent.dm --name sent",
    );
    expect(buildConnectionInstall(integration)).toContain("eve add connection/sent");
    expect(quickStart).toContain("approval: ({ toolName }) =>");
    expect(quickStart).toContain('? "user-approval"');
    expect(quickStart).toContain(': "not-applicable"');

    const { tools } = sentConnection;
    if (!tools || !("allow" in tools)) {
      throw new Error("Sent requires a tool allowlist.");
    }
    for (const toolName of tools.allow) {
      expect(quickStart).toContain(`"${toolName}"`);
    }

    expect(integrationMarkdown(integration)).toContain(quickStart);
  });
});

describe("Fireflies connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and gates meeting changes and Fred writes", () => {
    const integration = getIntegration("fireflies")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/fireflies.ts", import.meta.url),
      "utf8",
    );
    const policy = firefliesConnection.approval;

    expect(markdown).toContain("eve add connection/fireflies");
    expect(markdown).toContain(
      "vercel connect create fireflies --name fireflies --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("Fireflies must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "fireflies_get_transcripts",
      "fireflies_get_transcript",
      "fireflies_get_summary",
      "fred_session_gather",
      "fireflies__fireflies_search",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "fireflies_share_meeting",
      "fireflies_update_meeting_privacy",
      "fireflies_create_soundbite",
      "fireflies_create_upload_url",
      "fred_session_create",
      "fred_session_interact",
      "fireflies__future_tool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Fly.io connection setup", () => {
  it("uses host-based MCP Connect setup and requires approval for mutations and unknown tools", () => {
    const integration = getIntegration("fly")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/fly.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/fly");
    expect(markdown).toContain("vercel connect create mcp.fly.io --name fly");
    expect(markdown).toContain(source.trim());

    const { approval } = flyConnection;
    if (typeof approval !== "function") {
      throw new Error("Fly.io requires a per-tool approval policy.");
    }
    expect(approval({ toolName: "fly__get_fly_context" } as never)).toBe("not-applicable");
    expect(approval({ toolName: "fly__file_read" } as never)).toBe("not-applicable");
    for (const toolName of [
      "fly__file_write",
      "fly__file_delete",
      "fly__exec",
      "fly__exec_kill",
      "fly__service_stop",
      "fly__checkpoint_create",
      "fly__create_sprite",
      "fly__uncordon_machine",
      "fly__start_machine",
      "fly__create_postgres_database",
      "fly__future_tool",
    ]) {
      expect(approval({ toolName } as never), toolName).toBe("user-approval");
    }
  });
});

describe("GitLab connection setup", () => {
  it("registers the MCP server URL, matches the installed file, and gates tools that are not read-only", () => {
    const integration = getIntegration("gitlab")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/gitlab.ts", import.meta.url),
      "utf8",
    );
    const policy = gitlabConnection.approval;

    expect(markdown).toContain("eve add connection/gitlab");
    expect(markdown).toContain("vercel connect create gitlab.com/api/v4/mcp --name gitlab");
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("GitLab must define an approval policy.");
    const approvalFor = (toolAnnotations?: Record<string, unknown>) =>
      policy({ toolName: "gitlab__tool", toolAnnotations } as Parameters<typeof policy>[0]);

    expect(approvalFor({ readOnlyHint: true })).toBe("not-applicable");
    expect(approvalFor({ readOnlyHint: true, destructiveHint: true })).toBe("user-approval");
    expect(approvalFor({ readOnlyHint: false })).toBe("user-approval");
    expect(approvalFor({ destructiveHint: true })).toBe("user-approval");
    expect(approvalFor(undefined)).toBe("user-approval");
  });
});

describe("Neon connection setup", () => {
  it("generates the registry install and Vercel Connect configuration", () => {
    const integration = getIntegration("neon")!;
    const setup = buildConnectionSetup(integration);
    const quickStart = setup.variants["mcp:app"];

    expect(buildConnectionInstall(integration)).toContain("eve add connection/neon");
    expect(quickStart).toContain('url: "https://mcp.neon.tech/mcp"');
    expect(quickStart).toContain('auth: connect({ connector: "neon/neon", principalType: "app" })');
    expect(setup.configureVariants["mcp:app"]).toContain("vercel connect create neon");
    expect(setup.configureVariants["mcp:app"]).not.toContain("--name");
  });
});

describe("Sanity connection setup", () => {
  it("documents automatic MCP registration and user OAuth for Sanity", () => {
    const integration = getIntegration("sanity")!;
    const setup = buildConnectionSetup(integration);

    expect(buildConnectionInstall(integration)).toContain("eve add connection/sanity");
    expect(setup.variants["mcp:user"]).toContain('url: "https://mcp.sanity.io"');
    expect(setup.variants["mcp:user"]).toContain('auth: connect("sanity/sanity")');
    expect(integrationMarkdown(integration)).toContain(
      "vercel connect create sanity --name sanity --connection-method mcp",
    );
  });
});

describe("Klaviyo connection setup", () => {
  it("connects Klaviyo's remote MCP server through a host-keyed Connect connector", () => {
    const integration = getIntegration("klaviyo")!;
    const setup = buildConnectionSetup(integration);

    expect(buildConnectionInstall(integration)).toContain("eve add connection/klaviyo");
    expect(setup.variants["mcp:user"]).toContain('url: "https://mcp.klaviyo.com/mcp"');
    expect(setup.variants["mcp:user"]).toContain('auth: connect("klaviyo")');
    expect(setup.configureVariants["mcp:user"]).toContain(
      "vercel connect create mcp.klaviyo.com --name klaviyo",
    );
  });
});

describe("Tavily connection setup", () => {
  it("pins the MCP connection method for Tavily", () => {
    const integration = getIntegration("tavily")!;
    const setup = buildConnectionSetup(integration);

    expect(buildConnectionInstall(integration)).toContain("eve add connection/tavily");
    expect(setup.variants["mcp:user"]).toContain('url: "https://mcp.tavily.com/mcp"');
    expect(setup.variants["mcp:user"]).toContain('auth: connect("tavily")');
    expect(integrationMarkdown(integration)).toContain(
      "vercel connect create tavily --name tavily --connection-method mcp",
    );
  });
});

describe("Upstash connection setup", () => {
  it("documents the installed MCP connection and the native Vercel Connect create command", () => {
    const integration = getIntegration("upstash")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/upstash.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/upstash");
    expect(markdown).toContain("vercel connect create upstash-redis --name upstash");
    expect(markdown.replace(/\s+/g, " ")).toContain(source.trim().replace(/\s+/g, " "));
  });
});

describe("Exa connection setup", () => {
  it("pins the MCP Connect method and limits tools to search and fetch", () => {
    const integration = getIntegration("exa")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/exa.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/exa");
    expect(markdown).toContain("vercel connect create exa --name exa --connection-method mcp");
    expect(markdown).toContain(source.trim());
    expect(markdown).toContain('tools: { allow: ["web_search_exa", "web_fetch_exa"] }');
  });
});

describe("DataForSEO connection setup", () => {
  it("shows the Basic-auth connection file and required credentials in the gallery", () => {
    const integration = getIntegration("dataforseo")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/dataforseo.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/dataforseo");
    expect(markdown).toContain(source.trim());
    expect(markdown).toContain("DATAFORSEO_USERNAME");
    expect(markdown).toContain("DATAFORSEO_PASSWORD");
  });
});

describe("Jira connection setup", () => {
  it("matches the installed file, registers the v2 MCP server, and gates writes and Rovo-credit tools", () => {
    const integration = getIntegration("jira")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/jira.ts", import.meta.url),
      "utf8",
    );
    const policy = jiraConnection.approval;

    expect(markdown).toContain("eve add connection/jira");
    expect(markdown).toContain("vercel connect create mcp.atlassian.com/v2/mcp --name jira");
    expect(markdown).toContain(source.trim());
    expect(source).toContain('url: "https://mcp.atlassian.com/v2/mcp"');

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function") throw new Error("Jira must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "getAccessibleAtlassianResources",
      "discover",
      "executeRead",
      "getJiraIssue",
      "searchJiraIssuesUsingJql",
      "getConfluenceContent",
      "jira__searchConfluence",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "executeWrite",
      "executeDestructive",
      "createJiraIssue",
      "editJiraIssue",
      "transitionJiraIssue",
      "addOrEditJiraIssueComment",
      "updateConfluenceContent",
      "search",
      "getTeamworkGraphContext",
      "jira__futureTool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Keenable connection setup", () => {
  it("pins the MCP Connect method and limits tools to search and fetch", () => {
    const integration = getIntegration("keenable")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/keenable.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/keenable");
    expect(markdown).toContain(
      "vercel connect create keenable --name keenable --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());
    expect(markdown).toContain('tools: { allow: ["search_web_pages", "fetch_page_content"] }');
  });
});

describe("Search1API connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and gates credit-spending calls", () => {
    const integration = getIntegration("search1api")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/search1api.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/search1api");
    expect(markdown).toContain(
      "vercel connect create search1api --name search1api --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());
    expect(markdown).toContain("approval: always()");
  });
});

describe("Shop connection setup", () => {
  it("documents BYO OAuth Connect setup and gates checkout, spend, and unknown tools", () => {
    const integration = getIntegration("shop")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/shop.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/shop");
    expect(markdown).toContain("vercel connect create shop --name shop --connection-method mcp");
    expect(markdown).toContain(source.trim());

    const { approval } = shopConnection;
    if (typeof approval !== "function") {
      throw new Error("Shop requires a per-tool approval policy.");
    }
    expect(approval({ toolName: "shop__search_catalog" } as never)).toBe("not-applicable");
    expect(approval({ toolName: "shop__get_account" } as never)).toBe("not-applicable");
    expect(approval({ toolName: "shop__complete_checkout" } as never)).toBe("user-approval");
    expect(approval({ toolName: "shop__create_spend_request" } as never)).toBe("user-approval");
    expect(approval({ toolName: "shop__get_spend_request" } as never)).toBe("user-approval");
    expect(approval({ toolName: "shop__future_tool" } as never)).toBe("user-approval");
  });
});

describe("Inkbox connection setup", () => {
  it("pins the MCP Connect method, matches the installed file, and gates outbound and unknown tools", () => {
    const integration = getIntegration("inkbox")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/inkbox.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/inkbox");
    expect(markdown).toContain(
      "vercel connect create inkbox --name inkbox --connection-method mcp",
    );
    expect(markdown).toContain(source.trim());

    const { approval } = inkboxConnection;
    if (typeof approval !== "function") {
      throw new Error("Inkbox requires a per-tool approval policy.");
    }
    expect(approval({ toolName: "inkbox__inkbox_identity_get" } as never)).toBe("not-applicable");
    expect(approval({ toolName: "inkbox__inkbox_note_create" } as never)).toBe("not-applicable");
    expect(approval({ toolName: "inkbox__inkbox_email_send" } as never)).toBe("user-approval");
    expect(approval({ toolName: "inkbox__inkbox_call_place" } as never)).toBe("user-approval");
    expect(approval({ toolName: "inkbox__inkbox_email_delete" } as never)).toBe("user-approval");
    expect(approval({ toolName: "inkbox__future_tool" } as never)).toBe("user-approval");
  });
});

describe("incident.io connection setup", () => {
  it("registers the MCP server URL, matches the installed file, and gates incident changes", () => {
    const integration = getIntegration("incident-io")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/incident-io.ts", import.meta.url),
      "utf8",
    );
    const policy = incidentIoConnection.approval;

    expect(markdown).toContain("eve add connection/incident-io");
    expect(markdown).toContain("vercel connect create mcp.incident.io/mcp --name incident-io");
    expect(markdown).toContain(source.trim());

    expect(typeof policy).toBe("function");
    if (typeof policy !== "function")
      throw new Error("incident.io must define an approval policy.");
    const approvalFor = (toolName: string) => policy({ toolName } as Parameters<typeof policy>[0]);

    for (const toolName of [
      "incident_list",
      "incident_show",
      "schedule_show",
      "api_operation_read",
      "incident-io__alert_stats",
    ]) {
      expect(approvalFor(toolName)).toBe("not-applicable");
    }
    for (const toolName of [
      "incident_create",
      "incident_update",
      "escalation_create",
      "escalation_respond",
      "status_page_draft_publish",
      "api_operation_write",
      "workflow_test_run",
      "incident-io__future_tool",
    ]) {
      expect(approvalFor(toolName)).toBe("user-approval");
    }
  });
});

describe("Shopify connection setup", () => {
  it("uses hand-authored sections without generating authentication variants", () => {
    const integration = getIntegration("shopify")!;
    const setup = buildConnectionSetup(integration);

    expect(setup.protocols).toEqual(["mcp"]);
    expect(setup.authModes).toEqual([]);
    expect(setup.variants).toEqual({});
    expect(setup.configureVariants).toEqual({});
    expect(integration.quickStart).toContain("defineMcpClientConnection");
    expect(integration.quickStart).toContain('process.env.EVE_DEV === "1"');
    expect(integration.quickStart).not.toContain("process.env.NODE_ENV");
    expect(integration.configure).toContain("SHOPIFY_STORE_DOMAIN");
    expect(integration.configure).not.toContain("UCP_AGENT_PROFILE_URL");
  });
});

describe("SpecStream connection setup", () => {
  it("uses the native Vercel Connect service, matches the installed file, and gates billable calls", () => {
    const integration = getIntegration("specstream")!;
    const markdown = integrationMarkdown(integration);
    const source = readFileSync(
      new URL("../../registry/connections/specstream.ts", import.meta.url),
      "utf8",
    );

    expect(markdown).toContain("eve add connection/specstream");
    expect(markdown).toContain("vercel connect create specstream --name specstream");
    expect(markdown).toContain(source.trim());
    expect(markdown).toContain("approval: always()");
  });
});

describe("Kernel extension setup", () => {
  it("uses Kernel's eve extension with Vercel Connect", () => {
    const integration = getIntegration("kernel")!;

    expect(integration.type).toBe("extension");
    expect(integration.install).toContain("eve add extension/kernel");
    expect(integration.quickStart).toContain('kernel({ connect: "kernel/kernel-mcp" })');
    expect(integration.configure).toContain("KERNEL_API_KEY");
    expect(integration.relatedResources?.map((resource) => resource.href)).toEqual([
      "https://vercel.com/kb/guide/build-a-browser-agent",
      "https://vercel.com/kb/guide/software-factory-browser",
    ]);
  });
});

describe("Nimble extension setup", () => {
  it("documents the API-key mount and approval-gated billable-run boundary", () => {
    const integration = getIntegration("nimble")!;

    expect(integration.type).toBe("extension");
    expect(integration.install).toContain("eve add extension/nimble");
    expect(integration.quickStart).toContain("NIMBLE_API_KEY");
    expect(integration.quickStart).toContain('import nimble from "@nimble-way/eve"');
    expect(integration.quickStart).toContain("agent/extensions/nimble/extension.ts");
    expect(integration.quickStart).toContain("require approval for every Agent API run");
    expect(integration.configure).toContain("untrusted third-party content");
    expect(integration.configure).toContain("billable, non-idempotent");
    expect(integration.configure).toContain("requires approval for every call");
  });
});

describe("Sanity Context extension setup", () => {
  it("documents the organization-token mount and links the Sanity connection", () => {
    const integration = getIntegration("sanity-context")!;

    expect(integration.type).toBe("extension");
    expect(integration.install).toContain("eve add extension/sanity-context");
    expect(integration.quickStart).toContain("SANITY_CONTEXT_MCP_URL");
    expect(integration.quickStart).toContain("SANITY_ORGANIZATION_TOKEN");
    expect(integration.quickStart).toContain('import sanityContext from "@sanity/context-eve"');
    expect(integration.quickStart).toContain("agent/extensions/sanity-context.ts");
    expect(integration.configure).toContain("All tools are read-only.");
    expect(integration.relatedResources?.map((resource) => resource.href)).toContain(
      "/integrations/sanity",
    );
    expect(getIntegration("sanity")!.relatedResources?.map((resource) => resource.href)).toContain(
      "/integrations/sanity-context",
    );
  });
});

describe("Vercel MCP connection setup", () => {
  it("offers user OAuth and shared app credential setup", () => {
    const integration = getIntegration("vercel")!;
    const setup = buildConnectionSetup(integration);
    const userQuickStart = setup.variants["mcp:user"];
    const appQuickStart = setup.variants["mcp:app"];

    expect(setup.authModes).toEqual(["user", "app"]);
    expect(userQuickStart).toContain('url: "https://mcp.vercel.com"');
    expect(userQuickStart).toContain('auth: connect("vercel")');
    expect(appQuickStart).toContain(
      'auth: connect({ connector: "vercel/your-connector", principalType: "app" })',
    );
    const userConfigure = setup.configureVariants["mcp:user"];
    const appConfigure = setup.configureVariants["mcp:app"];

    expect(userConfigure).toContain("vercel connect create vercel --name vercel");
    expect(userConfigure).toContain("Select None");
    expect(userConfigure).not.toContain("create api-key");
    expect(appConfigure).toContain("vercel connect create api-key --name vercel");
    expect(appConfigure).not.toContain("Select None");
    expect(appConfigure).toContain(
      "[Vercel token](https://vercel.com/kb/guide/how-do-i-use-a-vercel-api-access-token)",
    );
    expect(appConfigure).toContain("copy the returned connector UID into the App example");
    expect(appConfigure).toContain("token still belongs to the user who created it");

    const configure = renderConnectionVariants(setup, setup.configureVariants);
    expect(configure).toContain("### MCP · User");
    expect(configure).toContain("### MCP · App");
    expect(configure).not.toContain("vercel connect attach");
  });
});
