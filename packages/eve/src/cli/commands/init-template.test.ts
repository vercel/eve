import { describe, expect, it, vi } from "vitest";

import {
  downloadGitHubTemplateTarball,
  parseTemplateSource,
  templateArchiveUrl,
} from "./init-template.js";

describe("parseTemplateSource", () => {
  it("resolves official vercel/eve template names and optional refs", () => {
    expect(parseTemplateSource("eve-support-agent-template")).toEqual({
      label: "eve-support-agent-template",
      official: true,
      owner: "vercel",
      ref: "main",
      repo: "eve",
      subpath: "apps/templates/eve-support-agent-template",
    });

    expect(parseTemplateSource("eve-support-agent-template#v1.11.0")).toEqual({
      label: "eve-support-agent-template",
      official: true,
      owner: "vercel",
      ref: "v1.11.0",
      repo: "eve",
      subpath: "apps/templates/eve-support-agent-template",
    });
  });

  it("parses GitHub shorthand and subdirectory paths", () => {
    expect(parseTemplateSource("vercel-labs/eve-chat-template")).toEqual({
      label: "vercel-labs/eve-chat-template",
      official: false,
      owner: "vercel-labs",
      ref: "HEAD",
      repo: "eve-chat-template",
      subpath: "",
    });

    expect(
      parseTemplateSource("vercel/eve/apps/templates/eve-support-agent-template#release/1.11"),
    ).toEqual({
      label: "vercel/eve/apps/templates/eve-support-agent-template",
      official: true,
      owner: "vercel",
      ref: "release/1.11",
      repo: "eve",
      subpath: "apps/templates/eve-support-agent-template",
    });
  });

  it("parses GitHub repository and tree URLs", () => {
    expect(
      parseTemplateSource(
        "https://github.com/vercel/eve/tree/main/apps/templates/eve-support-agent-imessage-template",
      ),
    ).toEqual({
      label: "vercel/eve/apps/templates/eve-support-agent-imessage-template",
      official: true,
      owner: "vercel",
      ref: "main",
      repo: "eve",
      subpath: "apps/templates/eve-support-agent-imessage-template",
    });

    expect(parseTemplateSource("https://github.com/vercel-labs/eve-chat-template.git")).toEqual({
      label: "vercel-labs/eve-chat-template",
      official: false,
      owner: "vercel-labs",
      ref: "HEAD",
      repo: "eve-chat-template",
      subpath: "",
    });
  });

  it("rejects non-GitHub hosts, non-HTTPS URLs, credentials, and path traversal", () => {
    expect(() => parseTemplateSource("")).toThrow(/cannot be empty/i);
    expect(() => parseTemplateSource("http://github.com/vercel/eve")).toThrow(
      /Only https:\/\/github\.com/i,
    );
    expect(() => parseTemplateSource("https://127.0.0.1/vercel/eve")).toThrow(
      /Only https:\/\/github\.com/i,
    );
    expect(() => parseTemplateSource("https://user:pass@github.com/vercel/eve")).toThrow(
      /credentials/i,
    );
    expect(() => parseTemplateSource("https://github.com/vercel/eve/blob/main/README.md")).toThrow(
      /Unsupported GitHub template URL/i,
    );
    expect(() => parseTemplateSource("vercel/eve/apps/../secrets")).toThrow(
      /Invalid template path/i,
    );
    expect(() => parseTemplateSource("..")).toThrow(/Invalid template name/i);
    expect(() => parseTemplateSource("eve-support-agent-template#../main")).toThrow(
      /Invalid template git ref/i,
    );
  });

  it("builds codeload.github.com archive URLs", () => {
    const source = parseTemplateSource("eve-support-agent-template");
    expect(templateArchiveUrl(source)).toBe("https://codeload.github.com/vercel/eve/tar.gz/main");
  });
});

describe("downloadGitHubTemplateTarball", () => {
  it("downloads tarball bytes from codeload.github.com", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(payload, { status: 200 }));
    const bytes = await downloadGitHubTemplateTarball(
      parseTemplateSource("eve-support-agent-template"),
      fetchMock,
    );
    expect(bytes).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://codeload.github.com/vercel/eve/tar.gz/main",
      expect.objectContaining({ redirect: "follow" }),
    );
  });

  it("reports helpful 404 messages for official and third-party templates", async () => {
    const notFound = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    await expect(
      downloadGitHubTemplateTarball(parseTemplateSource("missing-template"), notFound),
    ).rejects.toThrow(/https:\/\/github\.com\/vercel\/eve\/tree\/main\/apps\/templates/);

    await expect(
      downloadGitHubTemplateTarball(parseTemplateSource("acme/no-such-repo"), notFound),
    ).rejects.toThrow(/acme\/no-such-repo@HEAD.*not found on GitHub/i);
  });

  it("rejects redirects to non-GitHub hosts", async () => {
    const redirected = new Response(new Uint8Array([1]), { status: 200 });
    Object.defineProperty(redirected, "url", { value: "https://evil.example.com/tar.gz" });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(redirected);

    await expect(
      downloadGitHubTemplateTarball(parseTemplateSource("eve-support-agent-template"), fetchMock),
    ).rejects.toThrow(/disallowed host/i);
  });
});
