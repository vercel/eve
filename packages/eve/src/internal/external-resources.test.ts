import { describe, expect, it } from "vitest";

import { buildExternalResourcesSnapshot } from "#internal/external-resources.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";

function makeGraph(
  nodes: ReadonlyArray<
    readonly [string, { readonly channels?: unknown[]; readonly connections?: unknown[] }]
  >,
): ResolvedAgentGraphBundle {
  const map = new Map(
    nodes.map(([id, n]) => [
      id,
      { agent: { channels: n.channels ?? [], connections: n.connections ?? [] } },
    ]),
  );
  return {
    nodesByNodeId: map as never,
    root: map.get("__root__") as never,
  };
}

describe("external resources", () => {
  it("projects complete connection and channel requirements", () => {
    const snapshot = buildExternalResourcesSnapshot({
      generatorVersion: "1.2.3",
      graph: makeGraph([
        [
          "__root__",
          {
            channels: [
              {
                adapterKind: "slack",
                logicalPath: "channels/slack.ts",
                manifest: {
                  $type: "https://docs.slack.dev/reference/app-manifest/",
                  display_information: { name: "slack" },
                },
                name: "slack",
                urlPath: "/eve/v1/slack",
                vercelConnect: {
                  connector: "slack/my-agent",
                  requirement: {
                    reference: "connector:slack/my-agent",
                    service: "slack",
                    subjectTypes: ["app"],
                    method: "slack",
                  },
                },
              },
            ],
            connections: [
              {
                connectionName: "linear",
                logicalPath: "connections/linear.ts",
                protocol: "mcp",
                url: "https://mcp.linear.app/mcp",
                vercelConnect: {
                  connector: "linear/my-agent",
                  requirement: {
                    reference: "connector:linear/my-agent",
                    service: "linear",
                    subjectTypes: ["user"],
                    method: "oauth",
                  },
                },
              },
              {
                connectionName: "legacy",
                logicalPath: "connections/legacy.ts",
                protocol: "mcp",
                url: "https://example.com/mcp",
                vercelConnect: { connector: "legacy" },
              },
            ],
          },
        ],
      ]),
    });

    expect(snapshot).toEqual({
      generator: { name: "eve", version: "1.2.3" },
      kind: "eve-external-resources",
      resources: [
        {
          protocol: { type: "mcp", url: "https://mcp.linear.app/mcp" },
          credentials: {
            method: "oauth",
            reference: "connector:linear/my-agent",
            service: "linear",
            subjectTypes: ["user"],
          },
          kind: "connection",
          logicalPath: "connections/linear.ts",
          name: "linear",
        },
        {
          credentials: {
            method: "slack",
            reference: "connector:slack/my-agent",
            service: "slack",
            subjectTypes: ["app"],
          },
          kind: "channel",
          logicalPath: "channels/slack.ts",
          manifest: {
            $type: "https://docs.slack.dev/reference/app-manifest/",
            display_information: { name: "slack" },
          },
          name: "slack",
          route: { path: "/eve/v1/slack" },
        },
      ],
      schemaVersion: 1,
    });
  });

  it("prepends the public route prefix to channel routes", () => {
    const graph = makeGraph([
      [
        "__root__",
        {
          channels: [
            {
              adapterKind: "custom",
              logicalPath: "channels/slack.ts",
              manifest: {
                $type: "https://docs.slack.dev/reference/app-manifest/",
                display_information: { name: "slack" },
              },
              name: "slack",
              urlPath: "/eve/v1/slack",
              vercelConnect: {
                connector: "slack/support",
                requirement: {
                  reference: "connector:slack/support",
                  service: "slack",
                  subjectTypes: ["app"],
                  method: "slack",
                },
              },
            },
          ],
        },
      ],
    ]);

    const snapshot = buildExternalResourcesSnapshot({
      generatorVersion: "1.2.3",
      graph,
      publicRoutePrefix: "/eve/agents/support",
    });

    expect(snapshot.resources[0]).toMatchObject({
      route: { path: "/eve/agents/support/eve/v1/slack" },
    });
  });

  it("rejects Connect-backed OpenAPI connections without an explicit baseUrl", () => {
    const graph = makeGraph([
      [
        "__root__",
        {
          connections: [
            {
              connectionName: "example",
              logicalPath: "connections/example.ts",
              protocol: "openapi",
              url: "",
              vercelConnect: {
                connector: "example",
                requirement: {
                  reference: "connector:example",
                  service: "example",
                  subjectTypes: ["user"],
                },
              },
            },
          ],
        },
      ],
    ]);

    expect(() => buildExternalResourcesSnapshot({ generatorVersion: "1.2.3", graph })).toThrow(
      'Connect-backed OpenAPI connection "example" must set baseUrl explicitly.',
    );
  });

  it("includes requirements declared by nested subagents", () => {
    const requirement = {
      reference: "connector:linear/worker",
      service: "linear",
      subjectTypes: ["user" as const],
      method: "oauth",
    };
    const graph = makeGraph([
      ["__root__", {}],
      [
        "subagents/worker",
        {
          connections: [
            {
              connectionName: "linear",
              logicalPath: "subagents/worker/connections/linear.ts",
              protocol: "mcp",
              url: "https://mcp.linear.app/mcp",
              vercelConnect: { connector: "linear/worker", requirement },
            },
          ],
        },
      ],
    ]);

    expect(buildExternalResourcesSnapshot({ generatorVersion: "1.2.3", graph }).resources).toEqual([
      {
        protocol: { type: "mcp", url: "https://mcp.linear.app/mcp" },
        credentials: requirement,
        kind: "connection",
        logicalPath: "subagents/worker/connections/linear.ts",
        name: "linear",
      },
    ]);
  });
});
