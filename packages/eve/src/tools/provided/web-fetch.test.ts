import { describe, expect, it } from "vitest";

import { toolOutputContext } from "#testing/tool-output-context.js";
import { serializeInputSchema } from "#tools/schema.js";
import {
  createWebFetch,
  seenUrls,
  webFetch,
  WEB_FETCH_INPUT_SCHEMA,
} from "#tools/provided/web-fetch.js";
import { isFrameworkTool } from "#tools/provided/framework-tool.js";

function issues(value: unknown): readonly { readonly message: string }[] | undefined {
  const result = WEB_FETCH_INPUT_SCHEMA["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("Expected synchronous validation.");
  return result.issues;
}

describe("WEB_FETCH_INPUT_SCHEMA", () => {
  it.each([0, -1])("rejects a timeout of %s seconds", (timeout) => {
    expect(issues({ timeout, url: "https://example.com" })).toEqual([
      expect.objectContaining({ message: "timeout must be greater than 0 seconds." }),
    ]);
  });

  it("accepts a positive timeout, including one above the 120-second cap", () => {
    expect(issues({ timeout: 0.5, url: "https://example.com" })).toBeUndefined();
    expect(issues({ timeout: 500, url: "https://example.com" })).toBeUndefined();
  });
});

describe("webFetch.toModelOutput", () => {
  it("renders standard results as plain text and preserves wrapper extra fields as JSON", async () => {
    expect(
      await webFetch.toModelOutput?.(
        {
          content: "# Docs",
          contentType: "text/markdown",
          truncated: false,
          url: "https://example.com",
        },
        toolOutputContext("web_fetch", "call_1"),
      ),
    ).toEqual({ type: "text", value: "# Docs" });

    expect(
      await webFetch.toModelOutput?.(
        {
          content: "# Docs",
          contentType: "text/markdown",
          truncated: true,
          url: "https://example.com",
        },
        toolOutputContext("web_fetch", "call_2"),
      ),
    ).toEqual({ type: "text", value: "# Docs\n[truncated]" });

    const wrapped = {
      content: "# Docs",
      contentType: "text/markdown",
      extra: true,
      truncated: false,
      url: "https://example.com",
    };
    expect(
      await webFetch.toModelOutput?.(wrapped as never, toolOutputContext("web_fetch", "call_3")),
    ).toEqual({ type: "json", value: wrapped });
  });
});

describe("createWebFetch", () => {
  it("preserves frameworkTool branding and validates options eagerly", () => {
    const guardedHttp = createWebFetch({ urlPolicy: "seen-only" });
    const exaFetch = createWebFetch({
      provider: "exa",
      urlPolicy: seenUrls({ allowDomains: ["vercel.com"] }),
    });
    expect(isFrameworkTool(guardedHttp)).toBe(true);
    expect(isFrameworkTool(exaFetch)).toBe(true);

    expect(() => createWebFetch({ maxUrls: 0 } as never)).toThrow("maxUrls");
    expect(() => createWebFetch({ maxUrls: 21 } as never)).toThrow("maxUrls");
    expect(() => createWebFetch({ provider: "unknown" as never })).toThrow("provider");
    expect(() => createWebFetch({ urlPolicy: "invalid" as never })).toThrow("urlPolicy");
    expect(() => createWebFetch({ unknownOption: true } as never)).toThrow("unknownOption");
  });

  it("validates single vs batch url inputs, prompt support, labels, and batch toModelOutput", async () => {
    const exaFetch = createWebFetch({ maxUrls: 2, provider: "exa" });
    const schema = exaFetch.inputSchema as {
      readonly "~standard": {
        validate(value: unknown): { readonly issues?: readonly { readonly message: string }[] };
      };
    };

    expect(schema["~standard"].validate({ url: "https://example.com" }).issues).toBeUndefined();
    expect(
      schema["~standard"].validate({
        prompt: "Extract pricing",
        urls: ["https://example.com/a", "https://example.com/b"],
      }).issues,
    ).toBeUndefined();
    expect(schema["~standard"].validate({}).issues).toEqual([
      expect.objectContaining({ message: "Provide either url or urls." }),
    ]);
    expect(
      schema["~standard"].validate({
        url: "https://example.com/a",
        urls: ["https://example.com/b"],
      }).issues,
    ).toEqual([expect.objectContaining({ message: "Provide either url or urls, not both." })]);
    expect(
      schema["~standard"].validate({
        urls: ["https://example.com/1", "https://example.com/2", "https://example.com/3"],
      }).issues,
    ).toEqual([expect.objectContaining({ message: "urls must contain between 1 and 2 URLs." })]);

    const label = exaFetch.label ? exaFetch.label.start : undefined;
    expect(label?.({ url: "https://example.com/a" })).toBe("Fetch https://example.com/a");
    expect(label?.({ urls: ["https://example.com/a", "https://example.com/b"] })).toBe(
      "Fetch 2 URLs",
    );

    expect(
      await exaFetch.toModelOutput?.(
        {
          results: [
            {
              content: "# A",
              contentType: "text/markdown",
              source: "crawled",
              title: "Alpha",
              truncated: false,
              url: "https://example.com/a",
            },
            {
              content: "Body B",
              contentType: "text/markdown",
              truncated: true,
              url: "https://example.com/b",
            },
          ],
        },
        toolOutputContext("web_fetch", "call_batch"),
      ),
    ).toEqual({
      type: "text",
      value:
        "## https://example.com/a — Alpha\n\n# A\n\n---\n\n## https://example.com/b\n\nBody B\n[truncated]",
    });

    expect(
      await exaFetch.toModelOutput?.(
        {
          content: "",
          contentType: "text/plain",
          error: "Backend quota exhausted",
          truncated: false,
          url: "https://example.com/fail",
        },
        toolOutputContext("web_fetch", "call_err_single"),
      ),
    ).toEqual({
      type: "text",
      value: "Error: Backend quota exhausted",
    });

    expect(
      await exaFetch.toModelOutput?.(
        {
          results: [
            {
              content: "",
              contentType: "text/plain",
              error: "Backend quota exhausted",
              truncated: false,
              url: "https://example.com/fail",
            },
          ],
        },
        toolOutputContext("web_fetch", "call_err_batch"),
      ),
    ).toEqual({
      type: "text",
      value: "## https://example.com/fail\n\nError: Backend quota exhausted",
    });

    const singleExa = createWebFetch({ maxUrls: 1, provider: "exa" });
    const singleSchema = serializeInputSchema(singleExa.inputSchema) as {
      readonly properties: {
        readonly url: { readonly description: string };
        readonly urls?: unknown;
      };
      readonly required?: readonly string[];
    };
    expect(singleSchema.required).toEqual(["url"]);
    expect(singleSchema.properties.urls).toBeUndefined();
    expect(singleSchema.properties.url.description).not.toContain("urls");

    const wrapped = { extra: true, results: [] };
    expect(
      await exaFetch.toModelOutput?.(
        wrapped as never,
        toolOutputContext("web_fetch", "call_extra"),
      ),
    ).toEqual({ type: "json", value: wrapped });
  });
});
