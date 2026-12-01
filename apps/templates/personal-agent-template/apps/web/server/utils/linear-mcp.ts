interface McpJsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: {
    tools?: McpTool[];
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { message: string };
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
  };
}

/** One display line per Linear issue, shared by the GraphQL and MCP transports. */
function issueLine(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const issue = value as { identifier?: string; title?: string; name?: string };
  if (issue.identifier && issue.title) {
    return `${issue.identifier} — ${issue.title}`;
  }

  return issue.title ?? issue.name ?? null;
}

function parseMcpBody(text: string): McpJsonRpcMessage | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed) as McpJsonRpcMessage;
  } catch {
    const messages: McpJsonRpcMessage[] = [];

    for (const line of trimmed.split("\n")) {
      const row = line.trim();
      if (!row.startsWith("data:")) {
        continue;
      }

      const payload = row.slice(5).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }

      try {
        messages.push(JSON.parse(payload) as McpJsonRpcMessage);
      } catch {
        // ignore malformed SSE chunks
      }
    }

    return messages.find((message) => message.result || message.error) ?? messages.at(-1) ?? null;
  }
}

async function linearMcpRequest(token: string, message: McpJsonRpcMessage, sessionId?: string) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const res = await fetch("https://mcp.linear.app/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(message),
  });

  const text = await res.text();

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    data: parseMcpBody(text),
    sessionId: res.headers.get("Mcp-Session-Id") ?? sessionId,
  };
}

/** Collects issue lines from an already-parsed JSON payload, or null to fall back to plain text. */
function issuesFromJson(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    return value.flatMap((item) => issueLine(item) ?? []);
  }

  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as { items?: unknown; issues?: unknown; nodes?: unknown };
  const collections = [record.items, record.issues, record.nodes].filter(Array.isArray);
  const issues = collections.flatMap((items) => items.flatMap((item) => issueLine(item) ?? []));

  return issues.length ? issues : null;
}

function issueLineFromText(text: string): string {
  const cleaned = text
    .replace(/^[-*]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
  const tagged = cleaned.match(/^(\[[^\]]+\])\s*(.+)$/);
  const body = tagged?.[2] ?? cleaned;

  const withId = body.match(/^([A-Z]+-\d+)\s*[:\u2014-]\s*(.+)$/);
  if (withId?.[1] && withId[2]) {
    return `${withId[1]} — ${withId[2]}`;
  }

  return tagged?.[1] ? `${tagged[1]} ${body}` : cleaned;
}

function issuesFromText(text: string): { results: string[]; error?: string } {
  const trimmed = text.trim();
  if (/^(MCP error|Input validation error)/i.test(trimmed)) {
    return { results: [], error: trimmed };
  }

  try {
    const issues = issuesFromJson(JSON.parse(trimmed) as unknown);
    if (issues !== null) {
      return { results: issues.slice(0, 5) };
    }
  } catch {
    // not JSON; read the block as plain text
  }

  return {
    results: trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map(issueLineFromText)
      .filter(Boolean)
      .slice(0, 5),
  };
}

function extractMcpResults(message: McpJsonRpcMessage | null): {
  results: string[];
  error?: string;
} {
  const results: string[] = [];

  for (const block of message?.result?.content ?? []) {
    if (block.type !== "text" || !block.text) {
      continue;
    }

    const extracted = issuesFromText(block.text);
    if (extracted.error) {
      return { results: [], error: extracted.error };
    }

    results.push(...extracted.results);
  }

  return { results: results.slice(0, 5) };
}

function buildListIssuesArgs(tool: McpTool) {
  const properties = tool.inputSchema?.properties ?? {};

  if ("limit" in properties) {
    return { limit: 5 };
  }

  if ("first" in properties) {
    return { first: 5 };
  }

  return {};
}

function pickListIssuesTool(tools: McpTool[]) {
  const preferred = ["list_issues", "search_issues", "listIssues", "get_issues"];
  return (
    tools.find((tool) => preferred.includes(tool.name)) ??
    tools.find((tool) => /issues/i.test(tool.name))
  );
}

export async function fetchLinearIssuesViaMcp(token: string) {
  const init = await linearMcpRequest(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "v", version: "1.0.0" },
    },
  });

  if (!init.ok || init.data?.error) {
    return {
      ok: false as const,
      error:
        init.data?.error?.message ?? `Linear MCP init failed: ${init.status} ${init.statusText}`,
    };
  }

  let sessionId = init.sessionId;

  await linearMcpRequest(
    token,
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    },
    sessionId,
  );

  const toolsList = await linearMcpRequest(
    token,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    },
    sessionId,
  );

  if (!toolsList.ok || toolsList.data?.error) {
    return {
      ok: false as const,
      error: toolsList.data?.error?.message ?? `Linear MCP tools/list failed: ${toolsList.status}`,
    };
  }

  sessionId = toolsList.sessionId ?? sessionId;
  const tools = toolsList.data?.result?.tools ?? [];
  const listTool = pickListIssuesTool(tools);

  if (!listTool) {
    return tools.length
      ? { ok: true as const, results: tools.slice(0, 5).map((tool) => tool.name) }
      : { ok: false as const, error: "Linear MCP returned no tools" };
  }

  const call = await linearMcpRequest(
    token,
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: listTool.name,
        arguments: buildListIssuesArgs(listTool),
      },
    },
    sessionId,
  );

  if (!call.ok || call.data?.error) {
    return {
      ok: false as const,
      error: call.data?.error?.message ?? `Linear MCP ${listTool.name} failed: ${call.status}`,
    };
  }

  const { results, error } = extractMcpResults(call.data);
  if (error) {
    return { ok: false as const, error };
  }

  if (!results.length) {
    return {
      ok: false as const,
      error: `Linear MCP ${listTool.name} returned no issues`,
    };
  }

  return { ok: true as const, results };
}

export async function fetchLinearIssuesViaGraphql(token: string) {
  for (const authorization of [`Bearer ${token}`, token]) {
    try {
      const res = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: "{ viewer { name } issues(first: 5) { nodes { identifier title } } }",
        }),
      });

      const body = (await res.json().catch(() => null)) as {
        data?: {
          viewer?: { name?: string };
          issues?: { nodes: Array<{ identifier: string; title: string }> };
        };
        errors?: Array<{ message: string }>;
      } | null;

      if (!res.ok || body?.errors?.length) {
        continue;
      }

      const issues = body?.data?.issues?.nodes ?? [];
      const viewer = body?.data?.viewer?.name;

      if (!issues.length) {
        return {
          ok: true as const,
          results: viewer
            ? [`Signed in as ${viewer} (no issues yet)`]
            : ["Connected (no issues yet)"],
        };
      }

      return {
        ok: true as const,
        results: issues.map((issue) => issueLine(issue)!),
      };
    } catch {
      // try next auth format
    }
  }

  return {
    ok: false as const,
    error: "Linear GraphQL API rejected the token",
  };
}
