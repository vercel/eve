import type { FilePart, ModelMessage, ToolResultPart, UserContent } from "ai";
import { describe, expect, it, vi } from "vitest";

import { EveAttachmentError } from "#attachments/errors.js";
import type { ChannelAdapter, FetchFileResult } from "#channel/adapter.js";
import { attachmentError } from "#channel/attachment-error.js";
import type { ContextContainer } from "#context/container.js";
import { buildBaseToolContext } from "#context/build-base-tool-context.js";
import { renderDefaultAttachment } from "./harness.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { requestPublicUrl } from "#execution/web-fetch/request.js";
import { createImportedHistoryMessages } from "#harness/messages.js";
import type { SandboxAccess } from "#sandbox/state.js";
import { decodeSandboxRef, isSandboxRefUrl } from "#shared/attachments/sandbox-refs.js";
import { runWithActiveSessionContext } from "#testing/active-session-context.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { captureLogRecords } from "#testing/log-records.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";

vi.mock("#execution/web-fetch/request.js", () => ({ requestPublicUrl: vi.fn() }));

interface SessionRunOptions {
  readonly channel?: ChannelAdapter<any>;
  readonly sandbox?: MockSandbox;
  readonly sandboxAccess?: SandboxAccess;
}

const runSession = <T>(
  options: SessionRunOptions | undefined,
  fn: (ctx: ContextContainer) => Promise<T> | T,
): Promise<T> =>
  runWithActiveSessionContext(
    {
      channel: options?.channel,
      sandbox: options?.sandboxAccess ?? options?.sandbox?.access,
      sessionId: "session_test",
      turn: { id: "turn_test_001", sequence: 1 },
    },
    fn,
  );

const stage = (content: UserContent, options?: SessionRunOptions) =>
  runSession(options, (ctx) => stageAttachmentsToSandbox(content, ctx)) as Promise<
    Exclude<UserContent, string>
  >;

const hydrate = (messages: ModelMessage[], options?: SessionRunOptions) =>
  runSession(options, (ctx) => hydrateSandboxAttachments(messages, ctx, renderDefaultAttachment));

const filePart = <T extends FilePart["data"]>(
  data: T,
  filename?: string,
  mediaType = "application/octet-stream",
) => ({
  data,
  ...(filename !== undefined && { filename }),
  mediaType,
  type: "file" as const,
});

const adapterOf = (overrides: Partial<ChannelAdapter<any>> = {}): ChannelAdapter<any> => ({
  kind: "custom-channel",
  state: {},
  ...overrides,
});

const pdfBytes = (paddingBytes: number): Buffer =>
  Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(paddingBytes, 0x25)]);

describe("stageAttachmentsToSandbox (resolvers, policies, and links)", () => {
  it("exposes the staged path to authored tools via getSandbox().readFile", async () => {
    const sandbox = mockSandbox({ id: "sbx_roundtrip" });
    const payload = "id,name\n1,alpha\n";

    const result = await runSession({ sandbox }, async (ctx) => {
      const staged = (await stageAttachmentsToSandbox(
        [filePart(Buffer.from(payload, "utf8"), "quarterly.csv", "text/csv")],
        ctx,
      )) as FilePart[];
      const stagedPath = staged[0]?.filename;
      if (typeof stagedPath !== "string") {
        throw new Error("Expected staged FilePart to carry a string filename.");
      }
      const toolCtx = buildBaseToolContext({
        options: { ctx, toolCallId: "call_test" },
        toolName: "read_attachment",
      });
      return await (await toolCtx.getSandbox()).readTextFile({ path: stagedPath });
    });

    expect(result).toBe(payload);
  });

  it("passes UserContent arrays with no FileParts through untouched", async () => {
    const sandbox = mockSandbox({ id: "sbx_no_files" });
    const content: UserContent = [{ text: "just text", type: "text" }];

    expect(await stage(content, { sandbox })).toBe(content);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("replaces each file with a note when no sandbox is bound, so history never keeps it", async () => {
    const staged = await stage([
      { text: "see attached", type: "text" },
      filePart(Buffer.from("bytes"), "orphan.txt", "text/plain"),
      filePart("eve-url:telegram-file:photo", "photo.jpg", "image/jpeg"),
    ]);

    expect(staged).toEqual([
      { text: "see attached", type: "text" },
      { text: "Attachment orphan.txt could not be stored: no sandbox is available.", type: "text" },
      { text: "Attachment photo.jpg could not be stored: no sandbox is available.", type: "text" },
    ]);
  });

  it("replaces data that is not bytes, base64, or a URL with a note", async () => {
    const sandbox = mockSandbox({ id: "sbx_unreadable" });
    const staged = await stage([filePart({ 0: 1, 1: 2 } as never, "photo.png", "image/png")], {
      sandbox,
    });

    expect(staged).toEqual([{ text: "Attachment photo.png could not be read.", type: "text" }]);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("dedupes repeated uploads of the same payload within one session", async () => {
    const sandbox = mockSandbox({ id: "sbx_dedupe" });
    const payload = Buffer.from("shared-payload", "utf8");

    const [first] = (await stage([filePart(payload, "one.txt", "text/plain")], {
      sandbox,
    })) as FilePart[];
    const [second] = (await stage([filePart(payload, "two.txt", "text/plain")], {
      sandbox,
    })) as FilePart[];

    const firstSha = /attachments\/([0-9a-f]{16})\//.exec(first?.filename ?? "")?.[1];
    const secondSha = /attachments\/([0-9a-f]{16})\//.exec(second?.filename ?? "")?.[1];
    expect(firstSha).toBeDefined();
    expect(firstSha).toBe(secondSha);
    expect(sandbox.writes).toHaveLength(2);
  });

  it("resolves URL FileParts via the bound adapter's fetchFile", async () => {
    const resolvedBytes = Buffer.from("resolved-ref-bytes", "utf8");
    let fetchFileCalls = 0;
    const channel = adapterOf({
      async fetchFile(url, context) {
        fetchFileCalls += 1;
        expect(url).toBe("https://example.com/file");
        expect(context?.state).toEqual({ installationTeamId: "T_INSTALLATION" });
        expect(context?.session.id).toEqual(expect.any(String));
        return resolvedBytes;
      },
      state: { installationTeamId: "T_INSTALLATION" },
    });
    const sandbox = mockSandbox({ id: "sbx_ref" });

    const staged = await stage(
      [
        { text: "what do you see?", type: "text" },
        filePart(new URL("https://example.com/file"), "report.csv", "text/csv"),
      ],
      { channel, sandbox },
    );

    expect(fetchFileCalls).toBe(1);
    expect(staged).toHaveLength(2);
    const part = staged[1] as FilePart;
    expect(part.filename).toMatch(/^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\/report\.csv$/);
    expect(isSandboxRefUrl(part.data)).toBe(true);
    expect(decodeSandboxRef(part.data as URL)).toMatchObject({
      mediaType: "text/csv",
      path: part.filename,
      size: resolvedBytes.byteLength,
    });
    expect(sandbox.writes).toHaveLength(1);
    expect((sandbox.writes[0]!.content as Buffer).equals(resolvedBytes)).toBe(true);
  });

  it("hands a string with any scheme to fetchFile instead of decoding it as base64", async () => {
    const urls: string[] = [];
    const channel = adapterOf({
      async fetchFile(url) {
        urls.push(url);
        return Buffer.from("stored-upload");
      },
    });
    const sandbox = mockSandbox({ id: "sbx_custom_scheme" });

    const [part] = (await stage([filePart("myapp-file:abc", "upload.txt", "text/plain")], {
      channel,
      sandbox,
    })) as FilePart[];

    expect(urls).toEqual(["myapp-file:abc"]);
    expect(decodeSandboxRef(part!.data as URL).size).toBe(Buffer.byteLength("stored-upload"));
  });

  it("turns a link with a scheme no channel resolves into a note", async () => {
    const sandbox = mockSandbox({ id: "sbx_unknown_scheme" });
    const staged = await stage([filePart("myapp-file:abc", "upload.txt", "text/plain")], {
      sandbox,
    });

    expect(staged).toEqual([
      {
        text: expect.stringMatching(/^Attachment upload\.txt could not be retrieved/),
        type: "text",
      },
    ]);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("refines FilePart.mediaType when fetchFile returns a FetchFileResult", async () => {
    const channel = adapterOf({
      async fetchFile(): Promise<FetchFileResult> {
        return { bytes: pngBytes(1, 1), mediaType: "image/png" };
      },
    });
    const [part] = (await stage([filePart(new URL("https://example.com/image"), "image")], {
      channel,
      sandbox: mockSandbox({ id: "sbx_refine" }),
    })) as FilePart[];

    expect(part!.mediaType).toBe("image/png");
  });

  it("preserves FilePart.mediaType when fetchFile returns a bare Buffer", async () => {
    const channel = adapterOf({
      async fetchFile() {
        return Buffer.from("CSV", "utf8");
      },
    });
    const [part] = (await stage(
      [filePart(new URL("https://example.com/report.csv"), "report.csv", "text/csv")],
      { channel, sandbox: mockSandbox({ id: "sbx_preserve" }) },
    )) as FilePart[];

    expect(part!.mediaType).toBe("text/csv");
  });

  it("downloads a link no channel resolver claims, so the provider never fetches it", async () => {
    vi.mocked(requestPublicUrl).mockResolvedValueOnce(
      new Response(pngBytes(1, 1), { headers: { "content-type": "image/png" } }),
    );
    const [part] = (await stage([filePart(new URL("https://example.com/a.bin"), "a.bin")], {
      channel: adapterOf(),
      sandbox: mockSandbox({ id: "sbx_public_link" }),
    })) as FilePart[];

    expect(vi.mocked(requestPublicUrl)).toHaveBeenCalledWith(
      "https://example.com/a.bin",
      expect.objectContaining({ maxResponseSize: 25 * 1024 * 1024 }),
    );
    expect(isSandboxRefUrl(part!.data)).toBe(true);
    expect(part!.mediaType).toBe("image/png");
  });

  it("turns a link eve can't download into a note", async () => {
    const sandbox = mockSandbox({ id: "sbx_bad_link" });
    vi.mocked(requestPublicUrl)
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(
        new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } }),
      )
      .mockRejectedValueOnce(new Error("URL must not target localhost"));

    const staged = await stage(
      [
        filePart("http://example.com/plain.pdf", "plain.pdf", "application/pdf"),
        filePart("https://example.com/gone.pdf", "gone.pdf", "application/pdf"),
        filePart("https://docs.example.com/d/1", "doc.pdf", "application/pdf"),
        filePart("https://127.0.0.1/internal.pdf", "internal.pdf", "application/pdf"),
      ],
      { sandbox },
    );

    expect(staged).toEqual([
      {
        text: "Attachment plain.pdf could not be retrieved: eve downloads only public https:// links.",
        type: "text",
      },
      {
        text: "Attachment gone.pdf could not be retrieved: The link returned HTTP 404.",
        type: "text",
      },
      {
        text: "Attachment doc.pdf could not be retrieved: The link returned a web page instead of a file.",
        type: "text",
      },
      {
        text: "Attachment internal.pdf could not be retrieved: The link could not be downloaded.",
        type: "text",
      },
    ]);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("downloads at most 10 links per message, one at a time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(requestPublicUrl).mockImplementation(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return new Response("bytes", { headers: { "content-type": "text/plain" } });
    });
    const content = Array.from({ length: 12 }, (_, index) =>
      filePart(`https://example.com/${index}.txt`, `${index}.txt`, "text/plain"),
    );

    const staged = await stage(content, { sandbox: mockSandbox({ id: "sbx_download_budget" }) });
    vi.mocked(requestPublicUrl).mockReset();

    expect(staged.filter((part) => part.type === "file")).toHaveLength(10);
    expect(staged.slice(10)).toEqual([
      {
        text: "Attachment 10.txt could not be retrieved: eve downloads at most 10 links per message.",
        type: "text",
      },
      {
        text: "Attachment 11.txt could not be retrieved: eve downloads at most 10 links per message.",
        type: "text",
      },
    ]);
    expect(maxInFlight).toBe(1);
  });

  it("holds every staged file to the channel's upload policy, on its bytes and verified type", async () => {
    vi.mocked(requestPublicUrl).mockResolvedValueOnce(
      new Response("a much larger file", { headers: { "content-type": "text/plain" } }),
    );
    const channel = adapterOf({
      uploadPolicy: { allowedMediaTypes: ["application/pdf", "text/*"], maxBytes: 64 },
    });
    const sandbox = mockSandbox({ id: "sbx_policy" });

    const staged = await stage(
      [
        filePart("https://example.com/notes.txt", "notes.txt", "text/plain"),
        filePart(pngBytes(1, 1), "scan.pdf", "application/pdf; version=1.7"),
        filePart(Buffer.alloc(65, 0x41), "big.txt", "text/plain"),
      ],
      { channel, sandbox },
    );

    expect(vi.mocked(requestPublicUrl)).toHaveBeenCalledWith(
      "https://example.com/notes.txt",
      expect.objectContaining({ maxResponseSize: 64 }),
    );
    expect(staged.slice(1)).toEqual([
      {
        text: "Attachment scan.pdf was not accepted: this channel doesn't accept image/png files.",
        type: "text",
      },
      {
        text: "Attachment big.txt was not accepted: it is 65 bytes, over this channel's 64-byte upload limit.",
        type: "text",
      },
    ]);
    expect(sandbox.writes).toHaveLength(1);
  });

  it("leaves a provider file reference for the provider to resolve", async () => {
    const sandbox = mockSandbox({ id: "sbx_reference" });
    const content: UserContent = [filePart({ openai: "file-abc" }, undefined, "application/pdf")];

    expect(await stage(content, { sandbox })).toEqual(content);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("degrades plain resolver errors to a channel-neutral safe note", async () => {
    const logs = captureLogRecords();
    const channel = adapterOf({
      async fetchFile() {
        throw new Error("boom https://secret.example/file?token=private");
      },
    });
    const sandbox = mockSandbox({ id: "sbx_threw" });

    const staged = await stage([filePart(new URL("https://example.com/a.bin"), "a.bin")], {
      channel,
      sandbox,
    });

    expect(staged).toEqual([
      {
        text: 'Attachment a.bin could not be retrieved: Attachment retrieval failed in the "custom-channel" channel.',
        type: "text",
      },
    ]);
    expect(staged[0]).not.toHaveProperty("text", expect.stringContaining("secret.example"));
    expect(sandbox.writes).toHaveLength(0);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "attachment resolver failed — degrading to text part",
      }),
    );
  });

  it("exposes the reason a channel gives with attachmentError to the model", async () => {
    const logs = captureLogRecords();
    const channel = adapterOf({
      async fetchFile() {
        throw attachmentError("The file is over 100 MB; send a smaller one.", {
          cause: new Error("upstream body exceeded 104857600 bytes"),
        });
      },
    });
    const sandbox = mockSandbox({ id: "sbx_propagate" });

    const staged = await stage([filePart(new URL("https://example.com/a.bin"), "a.bin")], {
      channel,
      sandbox,
    });

    expect(staged).toEqual([
      {
        text: "Attachment a.bin could not be retrieved: The file is over 100 MB; send a smaller one.",
        type: "text",
      },
    ]);
    expect(sandbox.writes).toHaveLength(0);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        fields: expect.objectContaining({ adapterKind: "custom-channel" }),
        level: "warn",
        message: "attachment resolver failed — degrading to text part",
      }),
    );
  });

  it("stages sibling attachments when one resolver call fails", async () => {
    const logs = captureLogRecords();
    const channel = adapterOf({
      async fetchFile(url) {
        if (url.endsWith("missing.bin")) {
          throw new EveAttachmentError({
            adapterKind: "custom-channel",
            kind: "resolver-threw",
            message: "Attachment service returned HTTP 503.",
          });
        }
        return { bytes: Buffer.from("available") };
      },
    });
    const sandbox = mockSandbox({ id: "sbx_partial_failure" });

    const staged = await stage(
      [
        filePart(new URL("https://example.com/missing.bin"), "missing.bin"),
        filePart(new URL("https://example.com/available.bin"), "available.bin"),
      ],
      { channel, sandbox },
    );

    expect(staged[0]).toEqual({
      text: "Attachment missing.bin could not be retrieved: Attachment service returned HTTP 503.",
      type: "text",
    });
    expect((staged[1] as FilePart).filename).toMatch(/\/available\.bin$/);
    expect(sandbox.writes).toHaveLength(1);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "attachment resolver failed — degrading to text part",
      }),
    );
  });

  it("works alongside non-file parts in the same user message", async () => {
    const sandbox = mockSandbox({ id: "sbx_mixed" });
    const staged = await stage(
      [
        { text: "what do you see?", type: "text" },
        { image: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png", type: "image" },
        filePart(Buffer.from("text", "utf8"), "notes.txt", "text/plain"),
      ],
      { sandbox },
    );

    expect(staged).toHaveLength(3);
    expect(staged[0]).toEqual({ text: "what do you see?", type: "text" });
    expect(staged[1]?.type).toBe("image");
    expect((staged[2] as FilePart).filename).toMatch(/\/attachments\/[0-9a-f]{16}\/notes\.txt$/);
    expect(sandbox.writes).toHaveLength(1);
  });
});

describe("hydrateSandboxAttachments", () => {
  const smallImageBytes = pngBytes(32, 32, 1024);
  const smallPdfBytes = pdfBytes(1024);

  it("hydrates small images inline as bytes — provider consumes them multimodally", async () => {
    const sandbox = mockSandbox({ id: "sbx_hydrate_image" });
    const staged = await stage(
      [
        { text: "describe the image", type: "text" },
        filePart(smallImageBytes, "logo.png", "image/png"),
      ],
      { sandbox },
    );
    expect(isSandboxRefUrl((staged[1] as FilePart).data)).toBe(true);

    const hydrated = await hydrate([{ content: staged, role: "user" }], { sandbox });
    const parts = hydrated[0]?.content as Exclude<UserContent, string>;
    const part = parts.find((p): p is FilePart => p.type === "file")!;
    expect(Buffer.isBuffer(part.data)).toBe(true);
    expect((part.data as Buffer).equals(smallImageBytes)).toBe(true);
    expect(part.mediaType).toBe("image/png");
    expect(part.filename).toMatch(/^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\/logo\.png$/);
    expect(parts).toEqual([
      { text: "describe the image", type: "text" },
      { text: `Attached file ${part.filename} (image/png)`, type: "text" },
      part,
    ]);
  });

  it("hydrates small PDFs inline as bytes — provider handles them natively", async () => {
    const sandbox = mockSandbox({ id: "sbx_hydrate_pdf" });
    const staged = await stage([filePart(smallPdfBytes, "doc.pdf", "application/pdf")], {
      sandbox,
    });
    const hydrated = await hydrate([{ content: staged, role: "user" }], { sandbox });
    const parts = hydrated[0]?.content as Exclude<UserContent, string>;
    const part = parts.find((p): p is FilePart => p.type === "file")!;
    expect(Buffer.isBuffer(part.data)).toBe(true);
    expect((part.data as Buffer).equals(smallPdfBytes)).toBe(true);
    expect(part.mediaType).toBe("application/pdf");
  });

  it.each([
    {
      bytes: () => Buffer.from("id,name\n1,alpha\n", "utf8"),
      filename: "report.csv",
      label: "non-inlinable text/csv",
      mediaType: "text/csv",
      prefix: "summarize",
    },
    {
      bytes: () => pngBytes(32, 32, 3 * 1024 * 1024 + 1),
      filename: "huge.png",
      label: "oversized image (>3 MiB)",
      mediaType: "image/png",
    },
    {
      bytes: () => pdfBytes(20 * 1024 * 1024 + 1),
      filename: "huge.pdf",
      label: "oversized PDF (>20 MiB)",
      mediaType: "application/pdf",
    },
    {
      bytes: () => Buffer.from([0x00, 0x01, 0x02, 0x03]),
      filename: "payload.bin",
      label: "unknown binary media type",
      mediaType: "application/octet-stream",
    },
  ])("substitutes $label with a text reference instead of bytes", async (entry) => {
    const sandbox = mockSandbox({ id: `sbx_${entry.filename}` });
    const input: UserContent = [
      ...(entry.prefix !== undefined ? [{ text: entry.prefix, type: "text" as const }] : []),
      filePart(entry.bytes(), entry.filename, entry.mediaType),
    ];
    const staged = await stage(input, { sandbox });
    const refPart = staged.find((p): p is FilePart => p.type === "file")!;
    expect(isSandboxRefUrl(refPart.data)).toBe(true);

    const hydrated = await hydrate([{ content: staged, role: "user" }], { sandbox });
    const parts = hydrated[0]?.content as Exclude<UserContent, string>;
    expect(parts).toEqual([
      ...(entry.prefix !== undefined ? [{ text: entry.prefix, type: "text" }] : []),
      { text: `Attached file ${refPart.filename} (${entry.mediaType})`, type: "text" },
    ]);
    expect(parts.filter((p) => p.type === "file")).toHaveLength(0);
  });

  it("inlines only images whose bytes prove a format every provider reads", async () => {
    const sandbox = mockSandbox({ id: "sbx_verified_media" });
    const staged = (await stage(
      [
        filePart(Buffer.from("not a png"), "fake.png", "image/png"),
        filePart(Buffer.from("ftypheic"), "photo.heic", "image/heic"),
        filePart(pngBytes(8001, 10), "wide.png", "image/png"),
        filePart(pngBytes(4, 4), "real.jpg", "image/jpeg"),
      ],
      { sandbox },
    )) as FilePart[];
    const hydrated = await hydrate([{ content: staged, role: "user" }], { sandbox });

    expect(staged.map((part) => part.mediaType)).toEqual([
      "application/octet-stream",
      "image/heic",
      "image/png",
      "image/png",
    ]);
    expect(hydrated[0]?.content).toEqual([
      { text: `Attached file ${staged[0]!.filename} (application/octet-stream)`, type: "text" },
      { text: `Attached file ${staged[1]!.filename} (image/heic)`, type: "text" },
      { text: `Attached file ${staged[2]!.filename} (image/png)`, type: "text" },
      { text: `Attached file ${staged[3]!.filename} (image/png)`, type: "text" },
      expect.objectContaining({ mediaType: "image/png", type: "file" }),
    ]);
  });

  it("applies the same rule to files a tool returns", async () => {
    const sandbox = mockSandbox({ id: "sbx_tool_gate" });
    const media = (data: Buffer, filename: string, mediaType = "image/png") => ({
      data: { data: data.toString("base64"), type: "data" as const },
      filename,
      mediaType,
      type: "file" as const,
    });
    const messages: ModelMessage[] = [
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                media(pngBytes(9000, 9000), "huge.png"),
                media(pngBytes(8, 8), "shot.png"),
                media(pngBytes(8, 8), "mislabeled.jpg", "image/jpeg"),
              ],
            },
            toolCallId: "shot-1",
            toolName: "screenshot",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const hydrated = await runSession({ sandbox }, async (ctx) =>
      hydrateSandboxAttachments(
        await stageToolResultMedia(messages, ctx),
        ctx,
        renderDefaultAttachment,
      ),
    );
    const [result] = hydrated[0]!.content as ToolResultPart[];
    expect(result!.output).toEqual({
      type: "content",
      value: [
        {
          text: expect.stringMatching(/^Attached file .*\/huge\.png \(image\/png\)$/),
          type: "text",
        },
        {
          text: expect.stringMatching(/^Attached file .*\/shot\.png \(image\/png\)$/),
          type: "text",
        },
        expect.objectContaining({ filename: "shot.png", type: "file" }),
        {
          text: expect.stringMatching(/^Attached file .*\/mislabeled\.jpg \(image\/png\)$/),
          type: "text",
        },
        expect.objectContaining({ filename: "mislabeled.jpg", mediaType: "image/png" }),
      ],
    });
  });

  it("renders a link or eve-url marker left in history by an older release as a note", async () => {
    const messages: ModelMessage[] = [
      {
        content: [
          { text: "what is in these?", type: "text" },
          filePart(new URL("https://docs.example.com/d/1"), "sheet.pdf", "application/pdf"),
          filePart("eve-url:telegram-file:photo", "photo.jpg", "image/jpeg"),
        ],
        role: "user",
      },
    ];

    const hydrated = await hydrate(messages);
    expect(hydrated[0]?.content).toEqual([
      { text: "what is in these?", type: "text" },
      { text: "Attachment sheet.pdf could not be retrieved.", type: "text" },
      { text: "Attachment photo.jpg could not be retrieved.", type: "text" },
    ]);
  });

  it("returns the input array unchanged (no allocation) when no messages contain sandbox refs", async () => {
    const messages: ModelMessage[] = [{ content: "plain text", role: "user" }];
    expect(await hydrate(messages, { sandbox: mockSandbox({ id: "sbx_noop" }) })).toBe(messages);
  });

  it("is idempotent on inline Buffer FileParts", async () => {
    const opts = { sandbox: mockSandbox({ id: "sbx_idempotent" }) };
    const pngMessages: ModelMessage[] = [
      { content: [filePart(pngBytes(8, 8), "pic.png", "image/png")], role: "user" },
    ];
    const firstPng = await hydrate(pngMessages, opts);
    expect(firstPng).toEqual(pngMessages);
    expect(await hydrate(firstPng, opts)).toEqual(firstPng);

    const textMessages: ModelMessage[] = [
      { content: [filePart(Buffer.from("hi", "utf8"), "hi.txt", "text/plain")], role: "user" },
    ];
    const firstText = await hydrate(textMessages, opts);
    expect(firstText).toEqual(textMessages);
    expect(await hydrate(firstText, opts)).toEqual(firstText);
  });

  it("degrades to a text reference when an inlinable sandbox ref points at a missing file", async () => {
    const logs = captureLogRecords();
    const danglingRef = new URL(
      "eve-sandbox:?path=%2Fworkspace%2Fattachments%2Fdeadbeefdeadbeef%2Fghost.png&size=5&type=image%2Fpng",
    );
    const hydrated = await hydrate(
      [
        {
          content: [
            { text: "what's in the image?", type: "text" },
            filePart(danglingRef, "/workspace/attachments/deadbeefdeadbeef/ghost.png", "image/png"),
          ],
          role: "user",
        },
      ],
      { sandbox: mockSandbox({ id: "sbx_missing" }) },
    );

    const parts = hydrated[0]?.content as Exclude<UserContent, string>;
    expect(parts).toEqual([
      { text: "what's in the image?", type: "text" },
      {
        text: "FileNotFound: Current snapshot may be newer and does not contain /workspace/attachments/deadbeefdeadbeef/ghost.png.",
        type: "text",
      },
    ]);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "sandbox-ref attachment bytes missing on hydration — degrading to text reference",
      }),
    );
  });

  it("survives a resume after the staging sandbox was torn down (#276)", async () => {
    const logs = captureLogRecords();
    const staged = await stage(
      [
        { text: "describe the image", type: "text" },
        filePart(smallImageBytes, "logo.png", "image/png"),
      ],
      { sandbox: mockSandbox({ id: "sbx_resume_stage" }) },
    );
    const stagedPath = (staged[1] as FilePart).filename as string;

    const hydrated = await hydrate([{ content: staged, role: "user" }], {
      sandbox: mockSandbox({ id: "sbx_resume_fresh" }),
    });

    expect(hydrated[0]?.content).toEqual([
      { text: "describe the image", type: "text" },
      {
        text: `FileNotFound: Current snapshot may be newer and does not contain ${stagedPath}.`,
        type: "text",
      },
    ]);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "sandbox-ref attachment bytes missing on hydration — degrading to text reference",
      }),
    );
  });

  it("degrades tool-result refs to text when the session sandbox cannot be resumed (#4833)", async () => {
    const logs = captureLogRecords();
    const staged = await runSession({ sandbox: mockSandbox({ id: "sbx_lost_stage" }) }, (ctx) =>
      stageToolResultMedia(
        [
          {
            content: [
              {
                output: {
                  type: "content",
                  value: [
                    {
                      data: { data: smallImageBytes.toString("base64"), type: "data" },
                      filename: "shot.png",
                      mediaType: "image/png",
                      type: "file",
                    },
                  ],
                },
                toolCallId: "shot-1",
                toolName: "screenshot",
                type: "tool-result",
              },
            ],
            role: "tool",
          },
        ],
        ctx,
      ),
    );
    const [stagedResult] = staged[0]!.content as ToolResultPart[];
    const stagedPath = decodeSandboxRef(
      (stagedResult!.output as { value: { data: { url: URL } }[] }).value[0]!.data.url,
    ).path;

    const lost = mockSandbox({ id: "sbx_lost" });
    const unavailable = async () => {
      throw new Error('just-bash session root "/tmp/sessions/lost" no longer exists.');
    };
    const hydrated = await hydrate(staged, {
      sandboxAccess: { ...lost.access, get: unavailable, open: unavailable },
    });

    const [result] = hydrated[0]!.content as ToolResultPart[];
    expect(result!.output).toEqual({
      type: "content",
      value: [
        {
          text: `FileNotFound: Current snapshot may be newer and does not contain ${stagedPath}.`,
          type: "text",
        },
      ],
    });
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "session sandbox unavailable, degrading attachments to text",
      }),
    );
  });

  it("does not inline a staged attachment that sandbox code overwrote (#4284)", async () => {
    const sandbox = mockSandbox({ id: "sbx_overwritten" });
    const staged = await stage([filePart(smallImageBytes, "logo.png", "image/png")], { sandbox });
    const stagedPath = (staged[0] as FilePart).filename as string;

    await sandbox.session.writeBinaryFile({
      content: Buffer.alloc(smallImageBytes.byteLength, 0x41),
      path: stagedPath,
    });

    const hydrated = await hydrate([{ content: staged, role: "user" }], { sandbox });
    expect(hydrated[0]?.content).toEqual([
      {
        text: `FileNotFound: Current snapshot may be newer and does not contain ${stagedPath}.`,
        type: "text",
      },
    ]);
  });

  it("does not touch the sandbox when every ref is non-inlinable — text references carry all the info", async () => {
    const sandbox = mockSandbox({ id: "sbx_no_read" });
    const staged = await stage(
      [filePart(Buffer.from("id,name\n1,alpha\n", "utf8"), "r.csv", "text/csv")],
      {
        sandbox,
      },
    );
    const readSpy = vi.spyOn(sandbox.session, "readBinaryFile");
    try {
      await hydrate([{ content: staged, role: "user" }], { sandbox });
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });
});

describe("stageHistoryAttachments", () => {
  it("stages imported user file parts via fetchFile and enforces one shared download cap across history", async () => {
    const sandbox = mockSandbox({ id: "sbx_imported_history" });
    const fetchFile = vi.fn<NonNullable<ChannelAdapter["fetchFile"]>>(async () => ({
      bytes: pdfBytes(64),
      filename: "contract.pdf",
      mediaType: "application/pdf",
    }));
    const channel: ChannelAdapter = { fetchFile, kind: "chatjs" };
    vi.mocked(requestPublicUrl).mockReset();
    vi.mocked(requestPublicUrl).mockImplementation(
      async () =>
        new Response(new Uint8Array(pngBytes(32, 32, 1024)), {
          headers: { "content-type": "image/png" },
          status: 200,
        }),
    );

    const fetched = await runSession({ channel, sandbox }, async (ctx) => {
      const lowered = createImportedHistoryMessages([
        {
          parts: [
            { text: "See contract", type: "text" },
            filePart("eve-url:chatjs-file://doc-1", "contract.pdf", "application/pdf"),
          ],
          role: "user",
        },
        { role: "assistant", text: "Got it." },
      ]);
      const staged = await stageHistoryAttachments(lowered, ctx);
      const hydrated = await hydrateSandboxAttachments(staged, ctx, renderDefaultAttachment);
      return { hydrated, staged };
    });

    expect(fetchFile).toHaveBeenCalledTimes(1);
    const stagedParts = fetched.staged[0]?.content as UserContent;
    expect(isSandboxRefUrl((stagedParts[1] as FilePart).data)).toBe(true);
    const hydratedParts = fetched.hydrated[0]?.content as UserContent;
    expect(hydratedParts[1]).toEqual({
      text: expect.stringContaining("contract.pdf (application/pdf)"),
      type: "text",
    });
    expect(hydratedParts[2]).toEqual(
      expect.objectContaining({ mediaType: "application/pdf", type: "file" }),
    );

    const manyMessages = Array.from({ length: 12 }, (_, index) => ({
      parts: [
        filePart(
          `https://files.example/img-${String(index)}.png`,
          `img-${String(index)}.png`,
          "image/png",
        ),
      ],
      role: "user" as const,
    }));
    const bounded = await runSession({ sandbox }, (ctx) =>
      stageHistoryAttachments(createImportedHistoryMessages(manyMessages), ctx),
    );

    expect(vi.mocked(requestPublicUrl)).toHaveBeenCalledTimes(10);
    const eleventh = ((bounded[10]?.content as UserContent | undefined) ?? [])[0];
    expect(eleventh).toEqual({
      text: expect.stringContaining("eve downloads at most 10 links per message."),
      type: "text",
    });
  });
});
