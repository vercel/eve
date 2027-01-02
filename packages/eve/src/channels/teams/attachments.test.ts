import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildTeamsTurnMessage,
  collectTeamsFileParts,
  createTeamsFetchFile,
  normalizeTeamsFilesPolicy,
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

  it.each([
    "https://169.254.169.254/latest/meta-data",
    "https://127.0.0.1/internal",
    "https://10.0.0.1/secret",
    "https://192.168.1.1/secret",
    "https://[::1]/internal",
    "https://[::ffff:169.254.169.254]/latest/meta-data",
    "https://localhost/internal",
  ])("rejects blocked destination %s even when allowedHosts is '*'", async (url) => {
    const apiFetch = vi.fn();
    const policy = normalizeTeamsFilesPolicy({ allowedHosts: "*", enabled: true });
    const fetchFile = createTeamsFetchFile(policy, {
      credentials: { tokenProvider: () => "connector-token" },
      fetch: apiFetch,
    });

    await expect(fetchFile(url)).resolves.toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(collectTeamsFileParts([{ contentType: "image/png", contentUrl: url }], policy)).toEqual(
      [],
    );
  });

  it.each([
    "https://user:pass@smba.trafficmanager.net/attachments/image",
    "https://user@files.example.com/report.pdf",
  ])("rejects URL credentials in %s", async (url) => {
    const apiFetch = vi.fn();
    const policy = normalizeTeamsFilesPolicy({ allowedHosts: "*", enabled: true });
    const fetchFile = createTeamsFetchFile(policy, {
      credentials: { tokenProvider: () => "connector-token" },
      fetch: apiFetch,
    });

    await expect(fetchFile(url)).resolves.toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("passes an abort signal timeout and cancels redirect response bodies", async () => {
    const canceled = vi.fn();
    const redirectBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        canceled();
      },
    });
    const apiFetch = vi.fn<typeof fetch>().mockImplementationOnce(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(redirectBody, {
        headers: { location: "https://169.254.169.254/latest/meta-data" },
        status: 302,
      });
    });
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: "*", enabled: true }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(fetchFile("https://files.example.com/start")).rejects.toThrow("not allowed");
    expect(canceled).toHaveBeenCalledTimes(1);
  });

  it("wraps invalid redirect Location headers in EveAttachmentError instead of throwing TypeError", async () => {
    const apiFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(null, {
        headers: { location: "http://[invalid" },
        status: 302,
      }),
    );
    const fetchFile = createTeamsFetchFile(
      normalizeTeamsFilesPolicy({ allowedHosts: ["files.example.com"], enabled: true }),
      { credentials: { tokenProvider: () => "connector-token" }, fetch: apiFetch },
    );

    await expect(fetchFile("https://files.example.com/start")).rejects.toMatchObject({
      adapterKind: "teams",
      kind: "resolver-threw",
      message: expect.stringMatching(/invalid location/),
    });
  });
});

describe("collectTeamsFileParts", () => {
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

  it("drops every attachment when files are disabled", () => {
    expect(collectTeamsFileParts([upload], normalizeTeamsFilesPolicy({ enabled: false }))).toEqual(
      [],
    );
  });

  it("maps Office file types, normalizes image/*, and defers generic MIME enforcement to staging", () => {
    const parts = collectTeamsFileParts(
      [
        {
          content: {
            downloadUrl: "https://contoso.sharepoint.com/personal/ada/plan.docx",
            fileType: "docx",
          },
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "plan.docx",
        },
        {
          content: {
            downloadUrl: "https://contoso.sharepoint.com/personal/ada/budget.xlsx",
            fileType: "xlsx",
          },
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "budget.xlsx",
        },
        {
          content: {
            downloadUrl: "https://contoso.sharepoint.com/personal/ada/deck.pptx",
            fileType: "pptx",
          },
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "deck.pptx",
        },
        {
          contentType: "image/*",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/A2/views/original",
          name: "pasted",
        },
      ],
      normalizeTeamsFilesPolicy(undefined),
    );

    expect(parts.map(({ filename, mediaType }) => ({ filename, mediaType }))).toEqual([
      {
        filename: "plan.docx",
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
      {
        filename: "pasted",
        mediaType: "application/octet-stream",
      },
    ]);
  });

  it("drops disallowed concrete MIME types at intake so accompanying text is preserved, while deferring generic MIME types", () => {
    const parts = collectTeamsFileParts(
      [
        {
          contentType: "text/plain",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/blocked/views/original",
          name: "notes.txt",
        },
        {
          contentType: "image/*",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/pasted/views/original",
          name: "pasted",
        },
      ],
      normalizeTeamsFilesPolicy({
        uploadPolicy: { allowedMediaTypes: ["image/*"] },
      }),
    );

    expect(parts.map(({ filename, mediaType }) => ({ filename, mediaType }))).toEqual([
      { filename: "pasted", mediaType: "application/octet-stream" },
    ]);

    const onlyDisallowed = collectTeamsFileParts(
      [
        {
          contentType: "text/plain",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/blocked/views/original",
          name: "notes.txt",
        },
      ],
      normalizeTeamsFilesPolicy({
        uploadPolicy: { allowedMediaTypes: ["image/*"] },
      }),
    );
    expect(onlyDisallowed).toEqual([]);
    expect(buildTeamsTurnMessage("Keep this message", onlyDisallowed)).toBe("Keep this message");
  });

  it("ignores prototype-named filename extensions and fileTypes when inferring MIME types", () => {
    const parts = collectTeamsFileParts(
      [
        {
          contentType: "application/octet-stream",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/p1/views/original",
          name: "readme.constructor",
        },
        {
          contentType: "application/octet-stream",
          contentUrl: "https://smba.trafficmanager.net/amer/v3/attachments/p2/views/original",
          name: "readme.__proto__",
        },
        {
          content: {
            downloadUrl: "https://contoso.sharepoint.com/personal/ada/file.toString",
            fileType: "constructor",
          },
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "file.toString",
        },
      ],
      normalizeTeamsFilesPolicy(undefined),
    );

    expect(parts.map(({ filename, mediaType }) => ({ filename, mediaType }))).toEqual([
      { filename: "readme.constructor", mediaType: "application/octet-stream" },
      { filename: "readme.__proto__", mediaType: "application/octet-stream" },
      { filename: "file.toString", mediaType: "application/octet-stream" },
    ]);
  });
});
