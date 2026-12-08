import type { FilePart, UserContent } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import { stageAttachmentsToSandbox } from "#harness/attachment-staging.js";
import { pngBytes } from "#internal/testing/media-fixtures.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { teamsChannel } from "#public/channels/teams/index.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";

import {
  collectTeamsFileParts,
  createTeamsFetchFile,
  normalizeTeamsFilesPolicy,
  type TeamsFilesConfig,
} from "./attachments.js";

describe("createTeamsFetchFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    "smba.trafficmanager.net",
    "smba.infra.gcc.teams.microsoft.com",
    "smba.infra.gov.teams.microsoft.us",
    "smba.infra.dod.teams.microsoft.us",
  ])("authenticates Bot Framework attachment downloads from %s", async (host) => {
    const apiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer connector-token");
      return new Response(Buffer.from("image"), {
        headers: { "content-type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", apiFetch);

    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({
        allowedHosts: [host],
        enabled: true,
      }),
      {
        credentials: { tokenProvider: () => "connector-token" },
        fetch: apiFetch,
      },
    );

    await expect(
      fetchFile(`https://${host}/amer/v3/attachments/ATTACHMENT/views/original`),
    ).resolves.toMatchObject({ mediaType: "image/png" });
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["https://smba.trafficmanager.net.evil.example/attachments/image"])(
    "does not send the Connector token to lookalike URLs: %s",
    async (url) => {
      const host = new URL(url).hostname;
      const apiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(Buffer.from("file"));
      });
      const tokenProvider = vi.fn(() => "connector-token");
      const fetchFile = createTeamsFetchFile(
        normalizeTeamsFilesPolicy({ allowedHosts: [host], enabled: true }),
        { credentials: { tokenProvider }, fetch: apiFetch },
      );

      await expect(fetchFile(url)).resolves.toBeTruthy();
      expect(tokenProvider).not.toHaveBeenCalled();
    },
  );

  it("stops a SharePoint download at the configured upload limit", async () => {
    const apiFetch = vi.fn(async () => new Response(new Uint8Array(2 * 1024 * 1024)));
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ uploadPolicy: { maxBytes: 1024 * 1024 } }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(
      fetchFile("https://contoso.sharepoint.com/personal/alice/report.pdf?tempauth=signed"),
    ).rejects.toThrow("it is over the 1 MB upload limit.");
  });

  it("rejects insecure URLs before fetching", async () => {
    const apiFetch = vi.fn();
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: ["smba.trafficmanager.net"], enabled: true }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(fetchFile("http://smba.trafficmanager.net/attachments/image")).resolves.toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("rejects alternate ports unless the allowlist names the port", async () => {
    const apiFetch = vi.fn();
    const tokenProvider = vi.fn(() => "connector-token");
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: ["smba.trafficmanager.net"], enabled: true }),
      { credentials: { tokenProvider }, fetch: apiFetch },
    );

    await expect(
      fetchFile("https://smba.trafficmanager.net:8443/attachments/image"),
    ).resolves.toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(tokenProvider).not.toHaveBeenCalled();
  });

  it("never authenticates an explicitly allowlisted alternate port", async () => {
    const apiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response(Buffer.from("file"));
    });
    const tokenProvider = vi.fn(() => "connector-token");
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({
        allowedHosts: ["smba.trafficmanager.net:8443"],
        enabled: true,
      }),
      { credentials: { tokenProvider }, fetch: apiFetch },
    );

    await expect(
      fetchFile("https://smba.trafficmanager.net:8443/attachments/image"),
    ).resolves.toBeTruthy();
    expect(tokenProvider).not.toHaveBeenCalled();
  });

  it("never sends the Connector token to arbitrary allowlisted hosts", async () => {
    const apiFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response(Buffer.from("public file"));
    });
    const tokenProvider = vi.fn(() => "connector-token");

    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: ["files.example.com"], enabled: true }),
      { credentials: { tokenProvider }, fetch: apiFetch },
    );

    await expect(fetchFile("https://files.example.com/report.pdf")).resolves.toBeTruthy();
    expect(tokenProvider).not.toHaveBeenCalled();
  });

  it("reports the status and host without leaking signed URL query parameters", async () => {
    const apiFetch = vi.fn(async () => new Response(null, { status: 401 }));
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({
        allowedHosts: ["smba.trafficmanager.net"],
        enabled: true,
      }),
      {
        credentials: { tokenProvider: () => "connector-token" },
        fetch: apiFetch,
      },
    );

    const result = fetchFile("https://smba.trafficmanager.net/attachments/image?sig=SECRET");
    await expect(result).rejects.toThrow("HTTP 401 for host smba.trafficmanager.net");
    await expect(result).rejects.not.toThrow("SECRET");
  });

  it.each([
    "https://files.example.com/redirected",
    "http://smba.trafficmanager.net/attachments/image",
    "https://smba.trafficmanager.net:8443/attachments/image",
    "https://smba.trafficmanager.net.evil.example/attachments/image",
  ])("rejects disallowed redirects before requesting %s", async (location) => {
    const apiFetch = vi.fn(async () => Response.redirect(location, 302));
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: ["smba.trafficmanager.net"], enabled: true }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(fetchFile("https://smba.trafficmanager.net/attachments/image")).rejects.toThrow(
      "not allowed",
    );
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("revalidates allowed redirects without forwarding the Connector token", async () => {
    const apiFetch = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer connector-token");
        return Response.redirect("https://files.example.com/image", 302);
      })
      .mockImplementationOnce(async (_url, init) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(Buffer.from("image"), { headers: { "content-type": "image/png" } });
      });
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({
        allowedHosts: ["smba.trafficmanager.net", "files.example.com"],
        enabled: true,
      }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(
      fetchFile("https://smba.trafficmanager.net/attachments/image"),
    ).resolves.toMatchObject({ mediaType: "image/png" });
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });
});

describe("collectTeamsFileParts", () => {
  const sharePointUpload = (name: string, fileType: string) => ({
    content: {
      downloadUrl: `https://contoso.sharepoint.com/personal/ada/${name}`,
      fileType,
    },
    contentType: "application/vnd.microsoft.teams.file.download.info",
    name,
  });

  const upload = {
    content: {
      downloadUrl: "https://contoso.sharepoint.com/personal/ada/report.pdf?tempauth=signed",
      fileType: "pdf",
    },
    contentType: "application/vnd.microsoft.teams.file.download.info",
    name: "report.pdf",
  };

  it("accepts SharePoint uploads and Bot Connector images by default", () => {
    const parts = collectTeamsFileParts(
      [
        upload,
        {
          contentType: "image/png",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/A1/views/original",
        },
        { contentType: "image/png", contentUrl: "https://images.example.com/chart.png" },
      ],
      normalizeTeamsFilesPolicy(undefined),
    );

    expect(
      parts.map(({ data, mediaType }) => ({ host: (data as URL).hostname, mediaType })),
    ).toEqual([
      { host: "contoso.sharepoint.com", mediaType: "application/pdf" },
      { host: "smba.trafficmanager.net", mediaType: "image/png" },
    ]);
  });

  it("maps Office file types and normalizes pasted image/* attachments under exact allowedMediaTypes", () => {
    const policy = normalizeTeamsFilesPolicy({
      uploadPolicy: {
        allowedMediaTypes: [
          "image/png",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ],
      },
    });
    const parts = collectTeamsFileParts(
      [
        sharePointUpload("report.docx", "docx"),
        sharePointUpload("budget.xlsx", "xlsx"),
        sharePointUpload("deck.pptx", "pptx"),
        sharePointUpload("legacy.doc", "doc"),
        sharePointUpload("legacy.xls", "xls"),
        sharePointUpload("legacy.ppt", "ppt"),
        {
          contentType: "image/*",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/A2/views/original",
        },
      ],
      policy,
    );

    expect(parts.map(({ filename, mediaType }) => ({ filename, mediaType }))).toEqual([
      {
        filename: "report.docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
      {
        filename: "budget.xlsx",
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
      {
        filename: "deck.pptx",
        mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      },
      { filename: "legacy.doc", mediaType: "application/msword" },
      { filename: "legacy.xls", mediaType: "application/vnd.ms-excel" },
      { filename: "legacy.ppt", mediaType: "application/vnd.ms-powerpoint" },
      { filename: "teams-attachment-6", mediaType: "application/octet-stream" },
    ]);
  });

  it.each<[string, TeamsFilesConfig]>([
    ["enabled: false", { enabled: false }],
    ["uploadPolicy: disabled", { uploadPolicy: "disabled" }],
    ["empty allowedMediaTypes", { uploadPolicy: { allowedMediaTypes: [] } }],
    ["maxBytes: 0", { uploadPolicy: { maxBytes: 0 } }],
  ])("drops every attachment when uploads are disabled (%s)", (_label, config) => {
    expect(collectTeamsFileParts([upload], normalizeTeamsFilesPolicy(config))).toEqual([]);
  });

  it("enforces exact allowedMediaTypes at staging for Office uploads, pasted images, and refused files", async () => {
    const docxUrl = "https://contoso.sharepoint.com/personal/ada/report.docx";
    const xlsxUrl = "https://contoso.sharepoint.com/personal/ada/budget.xlsx";
    const pptxUrl = "https://contoso.sharepoint.com/personal/ada/deck.pptx";
    const pngUrl = "https://smba.trafficmanager.net/amer/v3/attachments/PNG1/views/original";
    const gifUrl = "https://smba.trafficmanager.net/amer/v3/attachments/GIF1/views/original";
    const pdfUrl = "https://contoso.sharepoint.com/personal/ada/notes.pdf";
    const ooxmlBytes = Buffer.from("PK\x03\x04ooxml", "latin1");
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    const pdfBytes = Buffer.from("%PDF-1.7\n", "latin1");

    const apiFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === docxUrl) {
        return new Response(ooxmlBytes, {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (url === xlsxUrl) {
        return new Response(ooxmlBytes, {
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; charset=utf-8",
          },
        });
      }
      if (url === pptxUrl) {
        return new Response(ooxmlBytes);
      }
      if (url === pngUrl) {
        return new Response(pngBytes(1, 1));
      }
      if (url === gifUrl) {
        return new Response(gifBytes, { headers: { "content-type": "image/*" } });
      }
      if (url === pdfUrl) {
        return new Response(pdfBytes, { headers: { "content-type": "application/pdf" } });
      }
      return new Response("not found", { status: 404 });
    });

    const filesConfig: TeamsFilesConfig = {
      uploadPolicy: {
        allowedMediaTypes: [
          "image/png",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ],
      },
    };
    const channel = teamsChannel({
      api: { fetch: apiFetch },
      credentials: { tokenProvider: () => "connector-token", webhookVerifier: () => true },
      files: filesConfig,
    });
    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");

    const parts = collectTeamsFileParts(
      [
        sharePointUpload("report.docx", "docx"),
        sharePointUpload("budget.xlsx", "xlsx"),
        sharePointUpload("deck.pptx", "pptx"),
        { contentType: "image/*", contentUrl: pngUrl },
        { contentType: "image/*", contentUrl: gifUrl },
        sharePointUpload("notes.pdf", "pdf"),
      ],
      normalizeTeamsFilesPolicy(filesConfig),
    );

    const sandbox = mockSandbox({ id: "sbx_teams_policy" });
    const ctx = new ContextContainer();
    ctx.set(SandboxKey, sandbox.access);
    ctx.set(ChannelKey, channel.adapter);
    const staged = (await contextStorage.run(ctx, () =>
      stageAttachmentsToSandbox(parts as UserContent),
    )) as Exclude<UserContent, string>;

    expect(staged.slice(0, 4).map((part) => (part as FilePart).mediaType)).toEqual([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "image/png",
    ]);
    expect(staged.slice(4)).toEqual([
      {
        text: "Attachment teams-attachment-4 was not accepted: this channel doesn't accept image/gif files.",
        type: "text",
      },
      {
        text: "Attachment notes.pdf was not accepted: this channel doesn't accept application/pdf files.",
        type: "text",
      },
    ]);
    expect(sandbox.writes).toHaveLength(4);
  });
});
