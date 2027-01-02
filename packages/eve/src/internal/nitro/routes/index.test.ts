import { describe, expect, it } from "vitest";

import { buildHomePageResponse } from "#internal/nitro/routes/index.js";

function buildResponseForRequest(url: string, headers?: Record<string, string>): Response {
  return buildHomePageResponse({ agentName: "support-agent" }, new Request(url, { headers }));
}

describe("buildHomePageResponse", () => {
  it("returns a barebones HTML response", () => {
    const response = buildResponseForRequest("https://my-agent.example.com/");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("links out to the public docs site", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain("https://eve.dev/docs");
  });

  it("renders the eve wordmark as an inline SVG", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain('<div class="brand" aria-label="eve">');
    expect(body).toContain('viewBox="0 0 169 53"');
    expect(body).not.toContain('<h1 class="mono">eve</h1>');
  });

  it("renders the eve favicon as an embedded SVG", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain('<link rel="icon" href="data:image/svg+xml,');
    expect(body).toContain('type="image/svg+xml">');
  });

  it("renders and escapes the baked-in agent name", async () => {
    const response = buildHomePageResponse(
      { agentName: 'support"><script>alert(1)</script>' },
      new Request("https://my-agent.example.com/"),
    );
    const body = await response.text();

    expect(body).toContain("support&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(body).not.toContain("<script>alert(1)</script>");
  });

  it("renders dollar-containing values literally", async () => {
    const response = buildHomePageResponse(
      { agentName: "support-$&-agent" },
      new Request("https://my-agent.example.com/", {
        headers: {
          "x-forwarded-host": "agent-$&.example",
          "x-forwarded-proto": "https",
        },
      }),
    );
    const body = await response.text();

    expect(body).toContain("support-$&amp;-agent");
    expect(body).toContain("eve remote connect --url https://agent-$&amp;.example");
    expect(body).not.toContain("{{AGENT_NAME}}");
    expect(body).not.toContain("{{DEPLOYMENT_URL}}");
  });

  it("echoes the deployment origin into the `eve dev` hint", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain("eve remote connect --url https://my-agent.example.com");
    expect(body).not.toContain("eve dev {{DEPLOYMENT_URL}}");
  });

  it("prefers x-forwarded-host / x-forwarded-proto over the raw request URL", async () => {
    const body = await buildResponseForRequest("http://0.0.0.0:3000/", {
      "x-forwarded-host": "agent.production.example",
      "x-forwarded-proto": "https",
    }).text();

    expect(body).toContain("eve remote connect --url https://agent.production.example");
    expect(body).not.toContain("0.0.0.0");
  });

  it("uses the leftmost hop from a comma-separated x-forwarded-host", async () => {
    const body = await buildResponseForRequest("http://0.0.0.0:3000/", {
      "x-forwarded-host": "public.example, internal-edge-1, internal-edge-2",
      "x-forwarded-proto": "https",
    }).text();

    expect(body).toContain("eve remote connect --url https://public.example");
    expect(body).not.toContain("internal-edge");
  });

  it("accepts explicit default ports in x-forwarded-host for https (:443) and http (:80)", async () => {
    const httpsBody = await buildResponseForRequest("http://0.0.0.0:3000/", {
      "x-forwarded-host": "agent.example:443",
      "x-forwarded-proto": "https",
    }).text();
    expect(httpsBody).toContain("eve remote connect --url https://agent.example");
    expect(httpsBody).not.toContain("0.0.0.0");

    const httpBody = await buildResponseForRequest("http://0.0.0.0:3000/", {
      "x-forwarded-host": "agent.example:80",
      "x-forwarded-proto": "http",
    }).text();
    expect(httpBody).toContain("eve remote connect --url http://agent.example");
    expect(httpBody).not.toContain("0.0.0.0");
  });

  it("rejects invalid forwarded headers and falls back to the request origin", async () => {
    const cases: readonly {
      readonly label: string;
      readonly headers: Record<string, string>;
    }[] = [
      {
        label: "non-http protocol",
        headers: {
          "x-forwarded-host": "agent.example",
          "x-forwarded-proto": "javascript",
        },
      },
      {
        label: "path and shell metacharacters in host",
        headers: {
          "x-forwarded-host": "other.com/foo;id",
          "x-forwarded-proto": "https",
        },
      },
      {
        label: "userinfo in host",
        headers: {
          "x-forwarded-host": "user@other.example",
          "x-forwarded-proto": "https",
        },
      },
      {
        label: "query string in host",
        headers: {
          "x-forwarded-host": "other.example?a=1",
          "x-forwarded-proto": "https",
        },
      },
      {
        label: "fragment in host",
        headers: {
          "x-forwarded-host": "other.example#frag",
          "x-forwarded-proto": "https",
        },
      },
      {
        label: "HTML metacharacters in host",
        headers: {
          "x-forwarded-host": '"><script>alert(1)</script>',
          "x-forwarded-proto": "https",
        },
      },
    ];

    for (const { headers } of cases) {
      const body = await buildResponseForRequest("http://localhost:3000/", headers).text();
      expect(body).toContain("eve remote connect --url http://localhost:3000");
      expect(body).not.toContain("javascript:");
      expect(body).not.toContain("other.com");
      expect(body).not.toContain("other.example");
      expect(body).not.toContain("<script>alert(1)</script>");
    }
  });

  it("does not leak any agent configuration", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).not.toMatch(/openai|anthropic|gpt|claude/i);
    expect(body).not.toMatch(/instructions/i);
    expect(body).not.toMatch(/\/eve\/v1\//);
    expect(body).not.toContain("__EVE_UI_AGENT_INFO_ONLY_MODE__");
  });

  it("loads no external assets and asks search engines to skip the page", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain('<meta name="robots" content="noindex">');
    expect(body).toContain('<meta name="referrer" content="no-referrer">');
    expect(body).not.toMatch(/<script[^>]+src=/i);
    expect(body).not.toMatch(/<img[\s>]/i);
    expect(body).not.toMatch(/<link[^>]+href=["']https?:/i);
    expect(body).not.toMatch(/@import|url\(https?:/i);
  });

  it("renders an inline copy button wired to the terminal command", async () => {
    const body = await buildResponseForRequest("https://my-agent.example.com/").text();

    expect(body).toContain('<button type="button" class="terminal-copy"');
    expect(body).toContain("navigator.clipboard.writeText");
    expect(body).toContain("command.textContent");
  });
});
