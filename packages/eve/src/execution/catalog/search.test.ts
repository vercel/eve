import { describe, expect, it, vi } from "vitest";
import { ConnectionRegistryKey } from "#context/keys.js";
import { searchConnectionEvents, searchDirectoryCatalog } from "#execution/catalog/search.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";

import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  catalogContext,
  connectionTool,
  fakeConnection,
  inlineTool,
  subagentTool,
  type CatalogSkillSource,
  type FakeConnection,
} from "#testing/catalog-fixtures.js";
import { captureLogRecords } from "#testing/log-records.js";
import { labelCallbacks } from "#testing/tool-labels.js";

interface SearchOutput {
  readonly remaining: number;
  readonly results: readonly Record<string, unknown>[];
  readonly searched: number;
  readonly unavailable?: readonly Record<string, unknown>[];
}

async function searchFor(
  tools: readonly HarnessToolDefinition[],
  options: {
    readonly channels?: readonly unknown[];
    readonly connections?: readonly FakeConnection[];
    readonly skills?: readonly CatalogSkillSource[];
  } = {},
) {
  const { catalog, run } = await catalogContext({ ...options, tools });
  const search = catalog.advertised.get(SEARCH_TOOL_NAME)!;
  return (input: Record<string, unknown>) =>
    run(
      async () =>
        (await search.execute!(input, {
          ...OPTIONS,
          toolDirectory: catalog.directory,
        })) as SearchOutput,
    );
}

const OPTIONS = { messages: [], toolCallId: "call-1" };

const names = (output: SearchOutput) => output.results.map((result) => result.tool ?? result.skill);

describe("search", () => {
  const tools = [
    inlineTool("add"),
    inlineTool("refund_invoice", {
      deferred: true,
      description: "Refund a paid invoice.",
      schema: {
        type: "object",
        properties: { invoiceId: { type: "string" } },
        required: ["invoiceId"],
      },
    }),
    inlineTool("list_invoices", { deferred: true, description: "List invoices to refund later." }),
    inlineTool("export_ledger", { deferred: true, description: "Export the ledger." }),
    subagentTool("billing_specialist", {
      deferred: true,
      description: "Resolve billing disputes and refunds.",
    }),
  ];
  const skills = [
    { deferred: true, description: "How to refund a disputed charge.", name: "refund-policy" },
    { description: "Refund wording for replies.", name: "refund-voice" },
  ];

  it("ranks tools and skills together by name before description", async () => {
    const output = await (await searchFor(tools, { skills }))({ query: "refund" });

    expect(names(output)).toEqual([
      "refund-policy",
      "refund_invoice",
      "billing_specialist",
      "list_invoices",
    ]);
    expect(output.results[0]).toEqual({
      description: "How to refund a disputed charge.",
      path: "$HOME/.agents/skills/refund-policy/SKILL.md",
      skill: "refund-policy",
    });
    expect(output.results[1]).toEqual({
      description: "Refund a paid invoice.",
      signature: "refund_invoice(input: { invoiceId: string }): Promise<unknown>",
      tool: "refund_invoice",
    });
  });

  it("keeps both a hidden tool and a deferred skill when they share the exact same name", async () => {
    const output = await (
      await searchFor(
        [inlineTool("refund_invoice", { deferred: true, description: "Refund tool." })],
        {
          skills: [{ deferred: true, description: "Refund skill.", name: "refund_invoice" }],
        },
      )
    )({ query: "refund_invoice" });

    expect(output.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: "refund_invoice" }),
        expect.objectContaining({ skill: "refund_invoice" }),
      ]),
    );
  });

  it("labels a search with its query, then with how much it found", async () => {
    const { catalog, run } = await catalogContext({ skills, tools });
    const search = catalog.advertised.get(SEARCH_TOOL_NAME)!;
    const label = labelCallbacks(search.label)!;
    const found = await run(() =>
      search.execute!({ query: "refund" }, { ...OPTIONS, toolDirectory: catalog.directory }),
    );

    expect(label.start!({ query: "refund" })).toBe("Search tools for “refund”");
    expect(label.complete!({ query: "refund" }, found)).toBe(
      "Searched tools for “refund”, found 4",
    );
    expect(label.complete!({ query: "zebra" }, { results: [] })).toBe(
      "Searched tools for “zebra”, found nothing",
    );
    const unavailable = (count: number) => ({
      results: [],
      unavailable: Array.from({ length: count }, (_, i) => ({
        connection: `c${i}`,
        error: "down",
      })),
    });
    expect(label.complete!({ query: "zebra" }, unavailable(1))).toBe(
      "Searched tools for “zebra”, found nothing; 1 connection unavailable",
    );
    expect(label.complete!({ query: "zebra" }, unavailable(2))).toBe(
      "Searched tools for “zebra”, found nothing; 2 connections unavailable",
    );
  });

  it("finds only deferred entries; direct tools and listed skills are already in context", async () => {
    const search = await searchFor(tools, { skills });

    expect(await search({ query: "add" })).toEqual({ remaining: 0, results: [], searched: 5 });
    expect(names(await search({ query: "refund voice" }))).not.toContain("refund-voice");
  });

  it("requires a query with at least one word", async () => {
    const search = await searchFor(tools, { skills });
    const schema = (await catalogContext({ tools })).catalog.advertised.get(SEARCH_TOOL_NAME)!
      .inputSchema as StandardSchemaV1;
    const needsWords =
      'search needs at least one word in query, such as a capability ("list open issues") or a name or connection prefix ("linear__").';

    expect(await schema["~standard"].validate({ limit: 5 })).toEqual({
      issues: [
        expect.objectContaining({ message: 'Instance does not have required property "query".' }),
      ],
    });
    await expect(search({ query: "  ^ " })).rejects.toThrow(needsWords);
    await expect(search({})).rejects.toThrow(needsWords);
  });

  it("returns the best matches up to limit, 10 by default, with how many it searched and left out", async () => {
    const many = [
      ...Array.from({ length: 60 }, (_, index) =>
        inlineTool(`report_${String(index).padStart(2, "0")}`, { deferred: true }),
      ),
      inlineTool("export_ledger", { deferred: true, description: "Export the ledger." }),
    ];
    const search = await searchFor(many);

    const top = await search({ limit: 50, query: "report" });
    expect(top).toMatchObject({ remaining: 10, searched: 61 });
    expect(await search({ query: "ledger" })).toMatchObject({ remaining: 0, searched: 61 });
    const best = names(top);
    expect(best).toHaveLength(50);
    expect(names(await search({ limit: 3, query: "report" }))).toEqual(best.slice(0, 3));
    expect(names(await search({ query: "report" }))).toEqual(best.slice(0, 10));

    const schema = (await catalogContext({ tools: many })).catalog.advertised.get(SEARCH_TOOL_NAME)!
      .inputSchema as StandardSchemaV1;
    expect(await schema["~standard"].validate({ limit: 51, query: "report" })).toEqual({
      issues: [expect.objectContaining({ path: ["limit"] })],
    });
    expect(await schema["~standard"].validate({ offset: 10, query: "report" })).toEqual({
      issues: [expect.objectContaining({ message: 'Unrecognized key: "offset"' })],
    });
  });

  describe("connections", () => {
    const linear = () =>
      fakeConnection({
        description: "Linear issues and projects",
        name: "linear",
        tools: [
          connectionTool("list_issues", {
            type: "object",
            properties: { team: { type: "string" } },
            required: ["team"],
          }),
          connectionTool("create_project"),
        ],
      });

    it("ranks connection tools with local entries under their full names", async () => {
      const output = await (
        await searchFor(tools, { connections: [linear()] })
      )({ query: "issues" });

      expect(output.results).toEqual([
        {
          description: "list_issues description",
          signature: "linear__list_issues(input: { team: string }): Promise<unknown>",
          tool: "linear__list_issues",
        },
        {
          description: "create_project description",
          signature: "linear__create_project(input: Record<string, unknown>): Promise<unknown>",
          tool: "linear__create_project",
        },
      ]);
    });

    it("finds a connection tool by the description of a referenced property", async () => {
      const billing = fakeConnection({
        description: "Payments",
        name: "billing",
        tools: [
          connectionTool("create", {
            type: "object",
            properties: { body: { $ref: "#/$defs/Invoice" } },
            $defs: { Invoice: { type: "object", description: "Invoice to bill a customer." } },
          }),
        ],
      });
      const output = await (
        await searchFor(tools, { connections: [billing] })
      )({ query: "customer" });

      expect(output.results.map((result) => result.tool)).toEqual(["billing__create"]);
    });

    it("lists a connection whose tools need sign-in as one result named after it, and never prompts", async () => {
      const notion = fakeConnection({
        description: "Notion pages and databases",
        listing: "sign-in",
        name: "notion",
        signIn: true,
        tools: [connectionTool("search_pages")],
      });
      const search = await searchFor(tools, { connections: [linear(), notion] });

      const signIn = {
        description: "Sign in to use the Notion tools: Notion pages and databases",
        signature: "notion(input: {}): Promise<unknown>",
        tool: "notion",
      };
      expect(await search({ query: "notion" })).toEqual({
        remaining: 0,
        results: [signIn],
        searched: 7,
      });
      expect(await search({ query: "linear__" })).toMatchObject({ searched: 2 });
      expect((await search({ query: "pages" })).results).toEqual([signIn]);
      expect(names(await search({ query: "notion__" }))).toEqual(["notion"]);
      expect(notion.signIns).toEqual([]);
    });

    it("answers a subscriptions__ search for a connection that needs sign-in with the sign-in result", async () => {
      const notion = fakeConnection({
        description: "Notion pages and databases",
        events: ["page.updated"],
        listing: "sign-in",
        name: "notion",
        signIn: true,
        tools: [connectionTool("search_pages")],
      });
      const search = await searchFor(tools, { connections: [notion] });

      const result = await search({ query: "subscriptions__notion__" });

      expect(result.results).toEqual([
        {
          description: "Sign in to use the Notion tools: Notion pages and databases",
          signature: "notion(input: {}): Promise<unknown>",
          tool: "notion",
        },
      ]);
      expect(notion.signIns).toEqual([]);
    });

    it("reports a subscriptions__ search for a connection that cannot start sign-in as unavailable, not as a sign-in tool", async () => {
      const vault = fakeConnection({
        events: ["secret.rotated"],
        listing: "sign-in",
        name: "vault",
        tools: [],
      });
      const search = await searchFor(tools, { connections: [vault] });

      const result = await search({ query: "subscriptions__vault__" });

      expect(result.results).toEqual([]);
      expect(result.unavailable).toEqual([
        {
          connection: "vault",
          error: '"vault" requires authorization and cannot start interactive sign-in.',
        },
      ]);
    });

    it("reports a connection that cannot start sign-in, and one whose tools fail to load, as unavailable", async () => {
      const logs = captureLogRecords();
      const vault = fakeConnection({ listing: "sign-in", name: "vault", tools: [] });
      const crm = fakeConnection({
        listing: new Error("upstream returned 502"),
        name: "crm",
        tools: [],
      });

      const output = await (
        await searchFor(tools, { connections: [linear(), vault, crm] })
      )({
        query: "issues",
      });

      expect(names(output)).toContain("linear__list_issues");
      expect(names(output)).not.toContain("vault");
      expect(output.unavailable).toEqual([
        {
          connection: "vault",
          error: '"vault" requires authorization and cannot start interactive sign-in.',
        },
        { connection: "crm", error: 'Failed to load tools for "crm": upstream returned 502' },
      ]);
      expect(logs.records).toContainEqual(
        expect.objectContaining({ level: "warn", message: "failed to load connection tools" }),
      );
    });

    it("reports a connection that doesn't list its tools within 10 seconds as unavailable, while other results return, and settles late without an unhandled rejection", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      vi.useFakeTimers();
      try {
        const crm = fakeConnection({ name: "crm", tools: [] });
        let settleLate!: (error: Error) => void;
        vi.spyOn(crm.client, "getToolMetadata").mockReturnValue(
          new Promise((_, reject) => {
            settleLate = reject;
          }),
        );
        let settled = false;
        const pending = (await searchFor(tools, { connections: [linear(), crm] }))({
          query: "issues",
        });
        void pending.then(() => (settled = true));

        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const output = await pending;

        expect(names(output)).toContain("linear__list_issues");
        expect(output.unavailable).toEqual([
          { connection: "crm", error: '"crm" did not list its tools within 10s. Try again later.' },
        ]);
        vi.useRealTimers();
        settleLate(new Error("the server answered after the timeout"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        process.off("unhandledRejection", unhandled);
      }
    });
  });

  describe("connection events", () => {
    it("reports a connection whose event catalog does not list within 10 seconds as unavailable, while other results return", async () => {
      vi.useFakeTimers();
      try {
        const slow = fakeConnection({ events: ["page.updated"], name: "notion", tools: [] });
        vi.spyOn(slow.client.eventActions!, "getEvents").mockReturnValue(new Promise(() => {}));
        const crm = fakeConnection({ name: "crm", tools: [connectionTool("list_issues")] });
        const pending = (await searchFor(tools, { connections: [crm, slow] }))({
          query: "issues",
        });
        await vi.advanceTimersByTimeAsync(10_000);
        const output = await pending;

        expect(names(output)).toContain("crm__list_issues");
        expect(output.unavailable).toEqual([
          {
            connection: "notion",
            error: '"notion" did not list its events within 10s. Try again later.',
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("subscription channels", () => {
    const channel = (name: string, catalog: unknown) => ({
      name,
      definition: { onEvent: () => null, catalog },
    });

    it("reports a channel whose event catalog does not resolve within 10 seconds as unavailable, while other results return", async () => {
      vi.useFakeTimers();
      try {
        const pending = (
          await searchFor(tools, {
            channels: [channel("github", () => new Promise(() => {}))],
          })
        )({ query: "refund" });
        await vi.advanceTimersByTimeAsync(10_000);
        const output = await pending;

        expect(names(output)).toContain("refund_invoice");
        expect(output.unavailable).toEqual([
          {
            connection: "github",
            error: '"github" did not list its events within 10s. Try again later.',
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("throws a source-without-events message for a subscriptions__ search on an empty channel", async () => {
      const search = await searchFor(tools, { channels: [channel("github", () => [])] });

      await expect(search({ query: "subscriptions__github__" })).rejects.toThrow(
        'Subscription source "github" has no events.',
      );
    });

    it("suggests the closest subscription source for a misspelled subscriptions__ namespace", async () => {
      const search = await searchFor(tools, { channels: [channel("github", () => [])] });

      await expect(search({ query: "subscriptions__githb__" })).rejects.toThrow(
        "Closest subscription sources: subscriptions__github.",
      );
    });

    it("reports a channel and connection sharing one name that both fail to list once in unavailable", async () => {
      const github = fakeConnection({
        listing: new Error("upstream returned 502"),
        name: "github",
        tools: [],
      });
      const search = await searchFor(tools, {
        channels: [
          channel("github", () => {
            throw new Error("no events");
          }),
        ],
        connections: [github],
      });

      const output = await search({ query: "github" });

      expect(output.unavailable).toEqual([
        {
          connection: "github",
          error: 'Failed to list the events of channel "github": no events',
        },
      ]);
    });
  });

  describe("ranking", () => {
    const search = searchFor(
      [
        inlineTool("pdf", { deferred: true, description: "Open a document." }),
        inlineTool("pdf_fill", {
          deferred: true,
          description: "Fill a PDF form from pdf fields.",
          schema: {
            type: "object",
            properties: { pdf: { type: "string", description: "The pdf to fill." } },
          },
        }),
        inlineTool("create_issue", { deferred: true, description: "File a local ticket." }),
        inlineTool("linear_report", { deferred: true, description: "Summarize Linear usage." }),
      ],
      {
        connections: [
          fakeConnection({
            description: "Linear issues and projects",
            name: "linear",
            tools: [
              connectionTool("create_issue"),
              connectionTool("create_project"),
              connectionTool("list_issues"),
            ],
          }),
          fakeConnection({
            description: "Jira issues",
            name: "jira",
            tools: [connectionTool("create_issue")],
          }),
          fakeConnection({
            description: "Service health",
            name: "ops",
            tools: [connectionTool("getHTTPServerStatus")],
          }),
          fakeConnection({ description: "Posts", name: "x", tools: [connectionTool("post")] }),
        ],
        skills: [{ deferred: true, description: "Fill PDF forms.", name: "pdf-forms" }],
      },
    );
    const ranked = async (query: string) => names(await (await search)({ limit: 50, query }));

    it("ranks an exact name first, above an entry that mentions it in more places", async () => {
      expect((await ranked("pdf")).slice(0, 2)).toEqual(["pdf", "pdf_fill"]);
    });

    it("ranks an exact full name above the same name under a connection's prefix", async () => {
      const results = await ranked("create_issue");

      expect(results[0]).toBe("create_issue");
      expect(results.slice(1, 3).sort()).toEqual(["jira__create_issue", "linear__create_issue"]);
      expect((await ranked("linear__create_issue"))[0]).toBe("linear__create_issue");
    });

    it("lists a connection's tools for its name, before an entry whose name starts with it", async () => {
      const results = await ranked("linear");

      expect(results.slice(0, 3).sort()).toEqual([
        "linear__create_issue",
        "linear__create_project",
        "linear__list_issues",
      ]);
      expect(results[3]).toBe("linear_report");
    });

    it("lists a connection's tools first only for its whole name, not a partial one", async () => {
      const search = await searchFor([inlineTool("git_status", { deferred: true })], {
        connections: [
          fakeConnection({
            name: "github",
            tools: [connectionTool("create_issue"), connectionTool("list_pulls")],
          }),
        ],
      });
      const ranked = async (query: string) => names(await search({ query }));

      expect(await ranked("git")).toEqual([
        "git_status",
        "github__create_issue",
        "github__list_pulls",
      ]);
      expect((await ranked("github")).slice(0, 2)).toEqual([
        "github__create_issue",
        "github__list_pulls",
      ]);
    });

    it("matches a name prefix whose last word is partial", async () => {
      expect((await ranked("create_iss")).slice(0, 3).sort()).toEqual([
        "create_issue",
        "jira__create_issue",
        "linear__create_issue",
      ]);
      expect((await ranked("linear__cre")).slice(0, 2).sort()).toEqual([
        "linear__create_issue",
        "linear__create_project",
      ]);
    });

    it("matches the name after any namespace, not only a connection's, as exact or prefix", async () => {
      const search = await searchFor([
        inlineTool("sre__status_page_incidents_list", {
          deferred: true,
          description: "List open incidents.",
        }),
        inlineTool("sre__status_page_incident_get", {
          deferred: true,
          description: "Get one status page incident, with its status, page, and incidents linked.",
        }),
        inlineTool("support__refund", { deferred: true, description: "Refund an order." }),
        inlineTool("refund_policy", { deferred: true, description: "Read the refund policy." }),
      ]);
      const ranked = async (query: string) => names(await search({ query }));

      expect((await ranked("status page incidents"))[0]).toBe("sre__status_page_incidents_list");
      expect((await ranked("refund"))[0]).toBe("support__refund");
    });

    it("matches words in non-Latin scripts, alone or mixed with Latin words", async () => {
      const search = await searchFor([
        inlineTool("refund_order", { deferred: true, description: "주문 환불하기" }),
        inlineTool("cancel_order", { deferred: true, description: "Отменить заказ" }),
        inlineTool("list_orders", { deferred: true, description: "List orders." }),
      ]);
      const ranked = async (query: string) => names(await search({ query }));

      expect(await ranked("주문 환불")).toEqual(["refund_order"]);
      expect(await ranked("заказ")).toEqual(["cancel_order"]);
      expect(await ranked("환불 orders")).toContain("refund_order");
    });

    it("keeps a name without a namespace whole for exact and prefix matches", async () => {
      const search = await searchFor([
        inlineTool("xrefund", { deferred: true, description: "Refund a charge." }),
        inlineTool("refund_policy", { deferred: true, description: "Read the policy." }),
      ]);
      const ranked = async (query: string) => names(await search({ query }));

      expect(await ranked("refund")).toEqual(["refund_policy", "xrefund"]);
      expect((await ranked("xrefund"))[0]).toBe("xrefund");
      expect((await ranked("refund_pol"))[0]).toBe("refund_policy");
    });

    it("leaves one-letter and filler words out of scoring unless the query has nothing else", async () => {
      const search = await searchFor([
        inlineTool("support__case_assign", {
          deferred: true,
          description: "Assign a support case to a teammate.",
        }),
        inlineTool("support__case_reply_draft", {
          deferred: true,
          description: "Write a response.",
        }),
      ]);
      const ranked = async (query: string) => names(await search({ query }));

      expect((await ranked("draft a reply to a support ticket"))[0]).toBe(
        "support__case_reply_draft",
      );
      expect(await ranked("a")).toContain("support__case_assign");
    });

    it("finds a one-letter connection by its name", async () => {
      expect((await ranked("x"))[0]).toBe("x__post");
    });

    it.each(["http server", "getHttpServer", "get_http_server_status"])(
      "splits camelCase and acronyms into words, so %s finds getHTTPServerStatus",
      async (query) => {
        expect((await ranked(query))[0]).toBe("ops__getHTTPServerStatus");
      },
    );

    it("lists a bare namespace by name, in a fixed order", async () => {
      expect(await ranked("linear__")).toEqual([
        "linear__create_issue",
        "linear__create_project",
        "linear__list_issues",
      ]);
    });
  });

  describe("namespace queries", () => {
    async function namespaced() {
      const crmApi = fakeConnection({
        description: "CRM customers and deals",
        name: "crm__api",
        tools: [
          connectionTool("get_customer"),
          connectionTool("list_customers"),
          connectionTool("list_deals"),
        ],
      });
      const notion = fakeConnection({
        listing: "sign-in",
        name: "notion",
        signIn: true,
        tools: [connectionTool("search_pages")],
      });
      const linear = fakeConnection({
        name: "linear",
        tools: [
          connectionTool("list_issues"),
          connectionTool("issue__create"),
          connectionTool("issue__create_comment"),
        ],
      });
      const broken = fakeConnection({
        listing: new Error("upstream returned 502"),
        name: "jira",
        tools: [],
      });
      const empty = fakeConnection({ name: "archive", tools: [] });
      const outside = [linear, broken].map((connection) =>
        vi.spyOn(connection.client, "getToolMetadata"),
      );
      const search = await searchFor(
        [
          inlineTool("crm__export", { deferred: true, description: "Export CRM accounts." }),
          inlineTool("export_ledger", {
            deferred: true,
            description: "Export the ledger to the crm.",
          }),
        ],
        { connections: [crmApi, notion, linear, broken, empty] },
      );
      return { notion, outside, search };
    }

    it("keeps only the namespace, including a connection mounted under it, and never lists other connections", async () => {
      const { outside, search } = await namespaced();

      const output = await search({ query: "crm__" });

      expect(names(output).sort()).toEqual([
        "crm__api__get_customer",
        "crm__api__list_customers",
        "crm__api__list_deals",
        "crm__export",
      ]);
      expect(output.unavailable).toBeUndefined();
      for (const getToolMetadata of outside) expect(getToolMetadata).not.toHaveBeenCalled();
    });

    it("ranks the namespace by the whole query, best match first", async () => {
      const { search } = await namespaced();

      const found = names(await search({ query: "crm__api__list deals" }));

      expect(found[0]).toBe("crm__api__list_deals");
      expect(found.every((name) => String(name).startsWith("crm__api__"))).toBe(true);
    });

    it("ranks a tool whose own name contains __ first for its exact full name", async () => {
      const { search } = await namespaced();

      expect(names(await search({ query: "linear__issue__create" }))[0]).toBe(
        "linear__issue__create",
      );
    });

    it("keeps a connection's sign-in entry, alone or with words after the namespace, without prompting", async () => {
      const { notion, search } = await namespaced();

      expect(names(await search({ query: "notion__" }))).toEqual(["notion"]);
      expect(names(await search({ query: "notion__search pages" }))).toEqual(["notion"]);
      expect(notion.signIns).toEqual([]);
    });

    it("ignores a leading ^ and trailing underscores", async () => {
      const { search } = await namespaced();
      const linear = await search({ query: "linear__" });

      expect(await search({ query: "^linear__" })).toEqual(linear);
      expect(await search({ query: "linear____" })).toEqual(linear);
    });

    it.each([
      ["Linear__", 'No entries are named "Linear__…". Closest connections: linear.'],
      [
        "nope__x",
        'No entries are named "nope__…". Find names in the catalog listing or your tool list, or call eve__search with plain words.',
      ],
      ["archive__", 'Connection "archive" has no tools.'],
      [
        "eve__reply structured output",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Your other terms ("structured output") were not searched. Call "eve__reply" directly if it is in your tool list, or call eve__search({ query: "structured output" }).',
      ],
      [
        "eve__reply",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Call "eve__reply" directly if it is in your tool list, or call eve__search with plain words.',
      ],
      [
        "eve__",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Call them directly if they are in your tool list, or call eve__search with plain words.',
      ],
      [
        "eve__nested__tool foo",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Your other terms ("foo") were not searched. Call "eve__nested__tool" directly if it is in your tool list, or call eve__search({ query: "foo" }).',
      ],
      [
        '"eve__reply" structured output',
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Your other terms ("structured output") were not searched. Call "eve__reply" directly if it is in your tool list, or call eve__search({ query: "structured output" }).',
      ],
      [
        '"eve__"',
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Call them directly if they are in your tool list, or call eve__search with plain words.',
      ],
      [
        "eve__reply --",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Call "eve__reply" directly if it is in your tool list, or call eve__search with plain words.',
      ],
      [
        "eve__reply eve__search",
        '"eve__…" names are built-in framework tools, not searchable catalog entries. Your other terms ("eve__search") were not searched. Call "eve__reply" directly if it is in your tool list, or call eve__search with plain words.',
      ],
    ])("fails for %s, a namespace with no entries or a reserved prefix", async (query, message) => {
      const { outside, search } = await namespaced();

      await expect(search({ query })).rejects.toThrow(message);
      if (query === "nope__x") {
        for (const getToolMetadata of outside) expect(getToolMetadata).not.toHaveBeenCalled();
      }
    });
  });

  it("deduplicates completeConnectionSignIn per connection across concurrent searchConnection and extraCollectors", async () => {
    const linear = fakeConnection({
      name: "linear",
      tools: [connectionTool("list_issues")],
    });
    const { catalog, ctx } = await catalogContext({ connections: [linear], tools: [] });
    const registry = ctx.get(ConnectionRegistryKey)!;
    const getClientSpy = vi.spyOn(registry, "getClient");
    let collectorSessionCalls = 0;

    await searchDirectoryCatalog({
      ctx,
      directory: catalog.directory,
      extraCollectors: [
        async ({ completeSignIn, ctx: innerCtx }) => {
          collectorSessionCalls += 1;
          const res = await searchConnectionEvents(
            registry,
            registry.getConnections()[0]!,
            innerCtx,
            completeSignIn,
          );
          return "unavailable" in res
            ? { candidates: [], unavailable: [res.unavailable] }
            : { candidates: res.candidates };
        },
      ],
      input: { query: "issues" },
    });

    expect(collectorSessionCalls).toBe(1);
    expect(getClientSpy).toHaveBeenCalledTimes(2);
  });
});
