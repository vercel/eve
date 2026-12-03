import { dirname } from "node:path";
import type { FilePart, ModelMessage, UserContent } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { cancelBashJobOnSandbox, pollBashJobOnSandbox } from "#execution/sandbox/bash.js";
import { ensureSandboxAccess } from "#execution/sandbox/ensure.js";
import {
  spawnBoundedCommand,
  withConnectionFastPaths,
  type ConnectionFastPaths,
} from "#execution/sandbox/internal-shell.js";
import { decodeSandboxRef, isSandboxRefUrl } from "#internal/attachments/sandbox-refs.js";
import { pngBytes } from "#internal/testing/media-fixtures.js";
import { type MockSandbox, mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { defineSandbox } from "#public/definitions/sandbox.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { withBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { SandboxState } from "#sandbox/state.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import {
  hydrateSandboxAttachments,
  moveToolResultFilesToUserMessages,
  stageAttachmentsToSandbox,
  stageToolResultMedia,
} from "#harness/attachment-staging.js";

const UTF8 = new TextEncoder();
const ATTACHMENTS_PATH_PATTERN = /^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\//;

function stageInSandbox(
  sandbox: MockSandbox,
  content: string | UserContent,
): Promise<string | UserContent> {
  const ctx = new ContextContainer();
  ctx.set(SandboxKey, sandbox.access);
  return contextStorage.run(ctx, () => stageAttachmentsToSandbox(content));
}

function findWrite(
  sandbox: ReturnType<typeof mockSandbox>,
  filenameSuffix: string,
): { path: string; content: string | Uint8Array } | undefined {
  return sandbox.writes.find((write) => write.path.endsWith(filenameSuffix));
}

describe("stageAttachmentsToSandbox", () => {
  it("passes plain-string messages through unchanged and never touches the sandbox", async () => {
    const sandbox = mockSandbox();
    const result = await stageInSandbox(sandbox, "summarize this");

    expect(result).toBe("summarize this");
    expect(sandbox.writes).toHaveLength(0);
    expect(sandbox.commandLog).toEqual([]);
  });

  it("stages a FilePart into the sandbox, rewrites data to an eve-sandbox: ref, and preserves mediaType", async () => {
    const sandbox = mockSandbox();
    const data = Buffer.from("id,name\n1,alpha\n", "utf8");
    const content: UserContent = [
      { type: "text", text: "summarize this csv" },
      { data, filename: "quarterly.csv", mediaType: "text/csv", type: "file" },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;

    expect(staged).toHaveLength(2);
    expect(staged[0]).toEqual({ type: "text", text: "summarize this csv" });
    const filePart = staged[1] as FilePart;
    expect(filePart.type).toBe("file");
    expect(filePart.mediaType).toBe("text/csv");
    expect(isSandboxRefUrl(filePart.data)).toBe(true);
    const ref = decodeSandboxRef(filePart.data as URL);
    expect(ref.mediaType).toBe("text/csv");
    expect(ref.size).toBe(data.byteLength);
    expect(ref.path).toMatch(/^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\/quarterly\.csv$/);
    expect(filePart.filename).toBe(ref.path);

    expect(sandbox.writes).toHaveLength(1);
    const write = sandbox.writes[0];
    expect(write?.path).toBe(ref.path);
    expect(write?.content).toEqual(data);
  });

  it("sanitizes caller-supplied filenames — path traversal is stripped to basename", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      {
        data: Buffer.from("root:x:0:0", "utf8"),
        filename: "../../etc/passwd",
        mediaType: "text/plain",
        type: "file",
      },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.filename?.endsWith("/passwd")).toBe(true);
    expect(filePart.filename).not.toContain("..");
    expect(sandbox.writes[0]?.path).toMatch(/\/attachments\/[0-9a-f]{16}\/passwd$/);
    expect(sandbox.writes[0]?.path).not.toContain("..");
  });

  it("replaces unsafe characters in the filename with underscores", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      {
        data: Buffer.from("hi", "utf8"),
        filename: "weird name!.txt",
        mediaType: "text/plain",
        type: "file",
      },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.filename?.endsWith("/weird_name_.txt")).toBe(true);
  });

  it("falls back to file-<sha> when no filename is supplied", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      {
        data: Buffer.from("raw", "utf8"),
        mediaType: "application/octet-stream",
        type: "file",
      },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.filename).toMatch(/\/attachments\/[0-9a-f]{16}\/file-[0-9a-f]{16}$/);
  });

  it("decodes data-URL file payloads before writing and rewrites data to a sandbox ref", async () => {
    const sandbox = mockSandbox();
    const payload = "id,name\n1,alpha";
    const dataUrl = `data:text/csv;base64,${Buffer.from(payload).toString("base64")}`;
    const content: UserContent = [
      { data: dataUrl, filename: "report.csv", mediaType: "text/csv", type: "file" },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.filename?.endsWith("/report.csv")).toBe(true);
    expect(isSandboxRefUrl(filePart.data)).toBe(true);
    const ref = decodeSandboxRef(filePart.data as URL);
    expect(ref.size).toBe(Buffer.byteLength(payload, "utf8"));
    expect(ref.mediaType).toBe("text/csv");

    const write = findWrite(sandbox, "report.csv");
    expect(write).toBeDefined();
    const written = write?.content as Buffer;
    expect(Buffer.isBuffer(written)).toBe(true);
    expect(written.toString("utf8")).toBe(payload);
  });

  it("decodes bare base64 strings the same way AI SDK DataContent does and rewrites data to a sandbox ref", async () => {
    const sandbox = mockSandbox();
    const payload = "hello-from-base64";
    const base64 = Buffer.from(payload, "utf8").toString("base64");
    const content: UserContent = [
      { data: base64, filename: "plain.txt", mediaType: "text/plain", type: "file" },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(isSandboxRefUrl(filePart.data)).toBe(true);

    const written = sandbox.writes[0]?.content as Buffer;
    expect(written.toString("utf8")).toBe(payload);
  });

  it("passes already-staged eve-sandbox: ref parts through unchanged (idempotent)", async () => {
    const sandbox = mockSandbox();
    const existingRef = new URL(
      "eve-sandbox:?path=%2Fworkspace%2Fattachments%2Fdeadbeef01234567%2Ffoo.png&size=42&type=image%2Fpng",
    );
    const content: UserContent = [
      {
        data: existingRef,
        filename: "/workspace/attachments/deadbeef01234567/foo.png",
        mediaType: "image/png",
        type: "file",
      },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.data).toBe(existingRef);
    expect(sandbox.writes).toHaveLength(0);
  });

  it("accepts ArrayBuffer and Uint8Array payloads transparently", async () => {
    const sandbox = mockSandbox();
    const arrayBufferBytes = UTF8.encode("array-buffer-payload").buffer;
    const uint8Bytes = UTF8.encode("uint8-payload");
    const content: UserContent = [
      {
        data: arrayBufferBytes,
        filename: "ab.bin",
        mediaType: "application/octet-stream",
        type: "file",
      },
      { data: uint8Bytes, filename: "u8.bin", mediaType: "application/octet-stream", type: "file" },
    ];

    await stageInSandbox(sandbox, content);

    const ab = findWrite(sandbox, "ab.bin")?.content as Buffer;
    const u8 = findWrite(sandbox, "u8.bin")?.content as Buffer;
    expect(ab.toString("utf8")).toBe("array-buffer-payload");
    expect(u8.toString("utf8")).toBe("uint8-payload");
  });

  it("dedupes identical payloads under the same SHA directory", async () => {
    const sandbox = mockSandbox();
    const bytes = Buffer.from("shared", "utf8");
    const content: UserContent = [
      { data: bytes, filename: "a.txt", mediaType: "text/plain", type: "file" },
      { data: bytes, filename: "b.txt", mediaType: "text/plain", type: "file" },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const first = staged[0] as FilePart;
    const second = staged[1] as FilePart;

    const firstSha = /attachments\/([0-9a-f]{16})\//.exec(first.filename ?? "")?.[1];
    const secondSha = /attachments\/([0-9a-f]{16})\//.exec(second.filename ?? "")?.[1];

    expect(firstSha).toBeDefined();
    expect(firstSha).toBe(secondSha);
  });

  it("passes non-file parts through untouched", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      { type: "text", text: "hi" },
      { type: "image", mediaType: "image/png", image: new Uint8Array([1, 2, 3]) },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as Exclude<UserContent, string>;

    expect(staged[0]).toEqual({ type: "text", text: "hi" });
    expect(staged[1]?.type).toBe("image");
    expect(sandbox.writes).toHaveLength(0);
  });

  it("falls back to application/octet-stream in the ref when mediaType is absent on the FilePart", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      { data: Buffer.from("bytes", "utf8"), filename: "x.bin", type: "file" } as FilePart,
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(isSandboxRefUrl(filePart.data)).toBe(true);
    const ref = decodeSandboxRef(filePart.data as URL);
    expect(ref.mediaType).toBe("application/octet-stream");
    expect(filePart.mediaType).toBe("application/octet-stream");
  });

  it("resolves authored paths through the sandbox so backend-specific workspace roots are honored", async () => {
    const sandbox = mockSandbox();
    const content: UserContent = [
      {
        data: Buffer.from("resolve", "utf8"),
        filename: "resolve.txt",
        mediaType: "text/plain",
        type: "file",
      },
    ];

    const staged = (await stageInSandbox(sandbox, content)) as UserContent;
    const filePart = staged[0] as FilePart;

    expect(filePart.filename).toMatch(ATTACHMENTS_PATH_PATTERN);
  });

  it("replaces an inbound file with a note when the sandbox cannot be resumed", async () => {
    const staged = await contextStorage.run(unresumableSandboxContext(), () =>
      stageAttachmentsToSandbox([
        { text: "see attached", type: "text" },
        {
          data: UTF8.encode("hello"),
          filename: "notes.txt",
          mediaType: "text/plain",
          type: "file",
        },
      ]),
    );

    expect(staged).toEqual([
      { text: "see attached", type: "text" },
      { text: "Attachment notes.txt could not be stored: no sandbox is available.", type: "text" },
    ]);
  });
});

function unresumableSandboxContext(): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SandboxKey, {
    captureState: async () => ({ session: null }),
    get: async () => {
      throw new Error('docker session "ses_1" is no longer available to resume.');
    },
    open: async () => {
      throw new Error('docker session "ses_1" is no longer available to resume.');
    },
    prepare() {},
    stop: async () => {},
  });
  return ctx;
}

describe("stageToolResultMedia", () => {
  it("preserves a remote tool-result file without resuming a sandbox", async () => {
    const messages: ModelMessage[] = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "report",
            output: {
              type: "content",
              value: [
                {
                  type: "file",
                  data: { type: "url", url: new URL("https://files.example/report.pdf") },
                  mediaType: "application/pdf",
                  filename: "report.pdf",
                },
              ],
            },
          },
        ],
      },
    ];

    const staged = await contextStorage.run(unresumableSandboxContext(), () =>
      stageToolResultMedia(messages),
    );

    expect(staged).toEqual(messages);
  });

  it("replaces a returned file with a note when the sandbox cannot be resumed", async () => {
    const ctx = unresumableSandboxContext();
    const toolResult = (value: unknown) =>
      ({
        content: [
          {
            output: { type: "content", value },
            toolCallId: "call-1",
            toolName: "inspect",
            type: "tool-result",
          },
        ],
        role: "tool",
      }) as ModelMessage;

    const staged = await contextStorage.run(ctx, () =>
      stageToolResultMedia([
        toolResult([
          {
            data: { data: "iVBORw0KGgo=", type: "data" },
            filename: "chart.png",
            mediaType: "image/png",
            type: "file",
          },
        ]),
      ]),
    );

    expect(staged).toEqual([
      toolResult([
        { text: "Returned file chart.png (image/png) could not be stored.", type: "text" },
      ]),
    ]);
  });

  it("replaces a returned file with a note when the sandbox rejects the write", async () => {
    const sandbox = mockSandbox();
    const ctx = new ContextContainer();
    ctx.set(SandboxKey, {
      ...sandbox.access,
      open: async () => ({
        ...sandbox.session,
        writeBinaryFile: async () => {
          throw new Error("sandbox is past its timeout");
        },
      }),
    });
    const toolResult = (value: unknown) =>
      ({
        content: [
          {
            output: { type: "content", value },
            toolCallId: "call-1",
            toolName: "inspect",
            type: "tool-result",
          },
        ],
        role: "tool",
      }) as ModelMessage;

    const staged = await contextStorage.run(ctx, () =>
      stageToolResultMedia([
        toolResult([
          {
            data: { data: "iVBORw0KGgo=", type: "data" },
            filename: "chart.png",
            mediaType: "image/png",
            type: "file",
          },
        ]),
      ]),
    );

    expect(staged).toEqual([
      toolResult([
        { text: "Returned file chart.png (image/png) could not be stored.", type: "text" },
      ]),
    ]);
  });
});

describe("hydrateSandboxAttachments", () => {
  function sessionContext(sessionId: string, sandbox: MockSandbox): ContextContainer {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, sessionId);
    ctx.set(SandboxKey, sandbox.access);
    return ctx;
  }

  function hydrate(ctx: ContextContainer, content: UserContent): Promise<ModelMessage[]> {
    return contextStorage.run(ctx, () => hydrateSandboxAttachments([{ content, role: "user" }]));
  }

  async function stageElsewhere(sandbox: MockSandbox, file: FilePart): Promise<FilePart> {
    const [staged] = (await stageInSandbox(sandbox, [file])) as FilePart[];
    return staged!;
  }

  async function stageInSession(ctx: ContextContainer, file: FilePart): Promise<FilePart> {
    const [staged] = (await contextStorage.run(ctx, () =>
      stageAttachmentsToSandbox([file]),
    )) as FilePart[];
    return staged!;
  }

  function png(filename: string, bytes: Buffer): FilePart {
    return { data: bytes, filename, mediaType: "image/png", type: "file" };
  }

  function fileNotFound(part: FilePart) {
    return {
      text: `FileNotFound: Current snapshot may be newer and does not contain ${part.filename}.`,
      type: "text",
    };
  }

  it("renders label-only refs without resuming the sandbox", async () => {
    const sandbox = mockSandbox();
    const csv = await stageElsewhere(sandbox, {
      data: Buffer.from("id,name\n1,alpha\n"),
      filename: "report.csv",
      mediaType: "text/csv",
      type: "file",
    });
    const open = vi.spyOn(sandbox.access, "open");

    const hydrated = await hydrate(sessionContext("ses_label_only", sandbox), [csv]);

    expect(hydrated[0]?.content).toEqual([
      { text: `Attached file ${csv.filename} (text/csv)`, type: "text" },
    ]);
    expect(open).not.toHaveBeenCalled();
  });

  it("hydrates an image staged in this session without resuming the sandbox", async () => {
    const sandbox = mockSandbox();
    const ctx = sessionContext("ses_staged_here", sandbox);
    const bytes = pngBytes(32, 32, 64);
    const image = await stageInSession(ctx, png("logo.png", bytes));
    const open = vi.spyOn(sandbox.access, "open");

    const hydrated = await hydrate(ctx, [image]);

    expect(hydrated[0]?.content).toEqual([
      { text: `Attached file ${image.filename} (image/png)`, type: "text" },
      { ...image, data: bytes, mediaType: "image/png" },
    ]);
    expect(open).not.toHaveBeenCalled();
  });

  it("omits unstaged images on recovery while still sending PDFs", async () => {
    const pdf = {
      data: Buffer.from("%PDF-1.7"),
      mediaType: "application/pdf",
      type: "file",
    } as const;
    const messages: ModelMessage[] = [
      { content: [{ image: pngBytes(16, 16), type: "image" }, pdf], role: "user" },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                {
                  data: { type: "url", url: new URL("https://example.com/chart.png") },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
              ],
            },
            toolCallId: "call_0",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const hydrated = await hydrateSandboxAttachments(messages, true);
    expect(hydrated[0]?.content).toEqual([{ text: "Image omitted.", type: "text" }, pdf]);
    expect(hydrated[1]).toMatchObject({
      content: [
        {
          output: { type: "content", value: [{ text: "Image chart.png omitted.", type: "text" }] },
        },
      ],
    });
  });

  it("does not serve bytes cached for one session to another", async () => {
    const image = await stageInSession(
      sessionContext("ses_owner", mockSandbox()),
      png("private.png", pngBytes(32, 32, 64)),
    );

    const hydrated = await hydrate(sessionContext("ses_bob", mockSandbox()), [image]);

    expect(hydrated[0]?.content).toEqual([fileNotFound(image)]);
  });

  it("reads uncached refs through one sandbox resume and serves later calls from memory", async () => {
    const sandbox = mockSandbox();
    const firstBytes = pngBytes(32, 32, 64);
    const secondBytes = pngBytes(16, 16, 64);
    const first = await stageElsewhere(sandbox, png("first.png", firstBytes));
    const second = await stageElsewhere(sandbox, png("second.png", secondBytes));
    const ctx = sessionContext("ses_cold_process", sandbox);
    const open = vi.spyOn(sandbox.access, "open");

    const calls = [await hydrate(ctx, [first, second]), await hydrate(ctx, [first, second])];

    for (const hydrated of calls) {
      expect(hydrated[0]?.content).toEqual([
        { text: `Attached file ${first.filename} (image/png)`, type: "text" },
        { ...first, data: firstBytes, mediaType: "image/png" },
        { text: `Attached file ${second.filename} (image/png)`, type: "text" },
        { ...second, data: secondBytes, mediaType: "image/png" },
      ]);
    }
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("never caches bytes that changed since staging", async () => {
    const sandbox = mockSandbox();
    const bytes = pngBytes(32, 32, 64);
    const image = await stageElsewhere(sandbox, png("logo.png", bytes));
    await sandbox.session.writeBinaryFile({
      content: Buffer.alloc(bytes.byteLength, 0x41),
      path: image.filename!,
    });
    const ctx = sessionContext("ses_overwritten", sandbox);

    expect((await hydrate(ctx, [image]))[0]?.content).toEqual([fileNotFound(image)]);
    expect((await hydrate(ctx, [image]))[0]?.content).toEqual([fileNotFound(image)]);
  });

  async function withEnsuredSandbox<T>(
    sessionId: string,
    fn: (args: {
      readonly access: Awaited<ReturnType<typeof ensureSandboxAccess>>;
      readonly ctx: ContextContainer;
      readonly getBacking: () => MockSandbox;
      readonly openAccess: (
        overrides?: Partial<{
          readonly contextSessionId: string;
          readonly ownsSandbox: boolean;
          readonly state: SandboxState | null;
        }>,
      ) => Promise<{
        readonly access: Awaited<ReturnType<typeof ensureSandboxAccess>>;
        readonly ctx: ContextContainer;
      }>;
    }) => Promise<T>,
    options: {
      readonly fastPaths?: (backing: MockSandbox) => ConnectionFastPaths;
      readonly onResume?: () => Promise<void> | void;
    } = {},
  ): Promise<T> {
    const createBacking = () => {
      const next = mockSandbox();
      if (options.fastPaths !== undefined) {
        withConnectionFastPaths(next.connection, options.fastPaths(next));
      }
      return next;
    };
    let backing = createBacking();
    const provider = defineSandboxProvider({
      name: "test-attachment-cache",
      environment: () => ({
        onSessionEnd: async () => {
          backing = createBacking();
        },
        prepare: async () => null,
        resume: async () => {
          await options.onResume?.();
          return backing.connection;
        },
        start: async () => ({ connection: backing.connection, state: null }),
      }),
    });
    const environment = provider.environment();
    const registry: RuntimeSandboxRegistry = {
      sandbox: {
        definition: {
          environment,
          kind: "independent",
          logicalPath: "sandbox.ts",
          revisionHash: "hash",
          selector: defineSandbox(() => environment.open()),
          sourceId: "sandbox",
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    };
    const artifacts = {
      manifest: {} as never,
      moduleMap: {} as never,
      sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
        { artifact: null, nodeId: "__root__", providerName: "test-attachment-cache" },
      ]),
    };
    return await withBundledCompiledArtifacts(artifacts, async () => {
      let primary: Awaited<ReturnType<typeof ensureSandboxAccess>> | undefined;
      const openAccess = async (
        overrides: Partial<{
          readonly contextSessionId: string;
          readonly ownsSandbox: boolean;
          readonly state: SandboxState | null;
        }> = {},
      ) => {
        const state =
          overrides.state !== undefined
            ? overrides.state
            : primary === undefined
              ? null
              : await primary.captureState();
        const next = await ensureSandboxAccess({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
          nodeId: "__root__",
          ownsSandbox: overrides.ownsSandbox ?? true,
          registry,
          sessionId,
          shutdownTracking: "none",
          state,
        });
        const contextSessionId = overrides.contextSessionId ?? sessionId;
        const nextCtx = new ContextContainer();
        nextCtx.set(SessionIdKey, contextSessionId);
        nextCtx.set(SessionKey, {
          auth: { current: null, initiator: null },
          sessionId: contextSessionId,
          turn: { id: "turn_1", sequence: 1 },
        });
        nextCtx.set(SandboxKey, next);
        return { access: next, ctx: nextCtx };
      };
      const initial = await openAccess({ state: null });
      primary = initial.access;
      return await fn({
        access: initial.access,
        ctx: initial.ctx,
        getBacking: () => backing,
        openAccess,
      });
    });
  }

  it("degrades to FileNotFound after removePath deletes a staged attachment while keeping unrelated cached refs (#6920)", async () => {
    await withEnsuredSandbox("ses_removed_6920", async ({ ctx, getBacking, openAccess }) => {
      const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
      const keepBytes = pngBytes(24, 24, 64);
      const pdf = await stageInSession(ctx, {
        data: pdfBytes,
        filename: "file.pdf",
        mediaType: "application/pdf",
        type: "file",
      });
      const keep = await stageInSession(ctx, png("keep.png", keepBytes));

      const firstTurn = await hydrate(ctx, [pdf, keep]);
      expect(firstTurn[0]?.content).toEqual([
        { text: `Attached file ${pdf.filename} (application/pdf)`, type: "text" },
        { ...pdf, data: pdfBytes, mediaType: "application/pdf" },
        { text: `Attached file ${keep.filename} (image/png)`, type: "text" },
        { ...keep, data: keepBytes, mediaType: "image/png" },
      ]);

      const nextTurn = await openAccess();
      const liveSandbox = (await nextTurn.access.get())!;
      await liveSandbox.writeTextFile({ content: "scratch", path: "notes.txt" });
      await liveSandbox.removePath({ path: "notes.txt" });
      await liveSandbox.removePath({ path: dirname(pdf.filename!), recursive: true });
      const readFile = vi.spyOn(getBacking().connection, "readFile");

      const secondTurn = await hydrate(nextTurn.ctx, [pdf, keep]);
      expect(secondTurn[0]?.content).toEqual([
        fileNotFound(pdf),
        { text: `Attached file ${keep.filename} (image/png)`, type: "text" },
        { ...keep, data: keepBytes, mediaType: "image/png" },
      ]);
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ path: pdf.filename }));
    });
  });

  it("degrades to FileNotFound after writeBinaryFile or writeFiles overwrites a staged attachment (#6920)", async () => {
    await withEnsuredSandbox("ses_overwritten_6920", async ({ access, ctx }) => {
      const firstBytes = pngBytes(32, 32, 64);
      const secondBytes = pngBytes(16, 16, 64);
      const first = await stageInSession(ctx, png("first.png", firstBytes));
      const second = await stageInSession(ctx, png("second.png", secondBytes));
      const liveSandbox = (await access.get())!;
      await liveSandbox.writeBinaryFile({
        content: Buffer.alloc(firstBytes.byteLength, 0x41),
        path: first.filename!,
      });
      await liveSandbox.writeFiles({
        files: [{ content: Buffer.alloc(secondBytes.byteLength, 0x42), path: second.filename! }],
      });

      const hydrated = await hydrate(ctx, [first, second]);
      expect(hydrated[0]?.content).toEqual([fileNotFound(first), fileNotFound(second)]);
    });
  });

  it("degrades to FileNotFound after sandbox.run, spawnBounded, and killed spawn processes remove attachments (#6920)", async () => {
    await withEnsuredSandbox(
      "ses_shell_6920",
      async ({ access, ctx, getBacking }) => {
        const liveSandbox = (await access.get())!;

        const first = await stageInSession(ctx, png("first.png", pngBytes(32, 32, 64)));
        await liveSandbox.run({ command: `rm -rf ${dirname(first.filename!)}` });
        expect((await hydrate(ctx, [first]))[0]?.content).toEqual([fileNotFound(first)]);

        const second = await stageInSession(ctx, png("second.png", pngBytes(16, 16, 64)));
        const readSpy = vi.spyOn(getBacking().connection, "readFile");
        await hydrate(ctx, [second]);
        expect(readSpy).not.toHaveBeenCalled();

        const bounded = await spawnBoundedCommand(liveSandbox, {
          command: `rm -rf ${dirname(second.filename!)}`,
        });
        await bounded.wait();
        expect((await hydrate(ctx, [second]))[0]?.content).toEqual([fileNotFound(second)]);

        const third = await stageInSession(ctx, png("third.png", pngBytes(20, 20, 64)));
        const spawned = await liveSandbox.spawn({ command: "long-running" });
        await hydrate(ctx, [third]);
        await getBacking().session.removePath({ path: dirname(third.filename!), recursive: true });
        await spawned.kill();
        expect((await hydrate(ctx, [third]))[0]?.content).toEqual([fileNotFound(third)]);
      },
      {
        fastPaths: (backing) => ({
          runLogin: async ({ command }) => {
            await backing.session.removePath({
              path: command.replace(/^rm -rf /, ""),
              recursive: true,
            });
            return { exitCode: 0, stderr: "", stdout: "" };
          },
          spawnBounded: async ({ command }) => {
            await backing.session.removePath({
              path: command.replace(/^rm -rf /, ""),
              recursive: true,
            });
            return {
              kill: async () => {},
              stderr: new ReadableStream({ start: (controller) => controller.close() }),
              stdout: new ReadableStream({ start: (controller) => controller.close() }),
              wait: async () => ({ exitCode: 0 }),
            };
          },
        }),
      },
    );
  });

  it("evicts cached attachments on background bash job poll while running and on cancel (#6920)", async () => {
    await withEnsuredSandbox(
      "ses_bash_job_6920",
      async ({ access, ctx, getBacking }) => {
        const liveSandbox = (await access.get())!;
        const first = await stageInSession(ctx, png("running.png", pngBytes(32, 32, 64)));
        await hydrate(ctx, [first]);
        await getBacking().session.removePath({ path: dirname(first.filename!), recursive: true });

        const polled = await pollBashJobOnSandbox(liveSandbox, {
          directory: "/tmp/.eve/jobs/job-1",
          pid: 42,
        });
        expect(polled).toEqual({ status: "running" });
        expect((await hydrate(ctx, [first]))[0]?.content).toEqual([fileNotFound(first)]);

        const second = await stageInSession(ctx, png("cancel.png", pngBytes(16, 16, 64)));
        await hydrate(ctx, [second]);
        await getBacking().session.removePath({ path: dirname(second.filename!), recursive: true });
        await cancelBashJobOnSandbox(liveSandbox, { directory: "/tmp/.eve/jobs/job-2", pid: 43 });
        expect((await hydrate(ctx, [second]))[0]?.content).toEqual([fileNotFound(second)]);
      },
      {
        fastPaths: () => ({
          runFast: async ({ command }) => {
            const marker = /eve-bash-poll:[0-9a-f-]+/.exec(command)?.[0];
            return {
              exitCode: 0,
              stderr: "",
              stdout: marker === undefined ? "" : `${marker} running\n`,
            };
          },
        }),
      },
    );
  });

  it("evicts on delete, end, gone resume, and separates generations including legacy null state (#6920)", async () => {
    let failResume = false;
    await withEnsuredSandbox(
      "ses_lifecycle_6920",
      async ({ access, ctx, getBacking, openAccess }) => {
        const bytes = pngBytes(32, 32, 64);
        const image = await stageInSession(ctx, png("logo.png", bytes));

        const replica = await openAccess({
          state: {
            session: {
              generation: "recreated-elsewhere",
              providerName: "test-attachment-cache",
              state: null,
              stateProtocolVersion: 1,
            },
          },
        });
        const replicaOpen = vi.spyOn(replica.access, "open");
        await hydrate(replica.ctx, [image]);
        expect(replicaOpen).toHaveBeenCalledTimes(1);

        const switched = await openAccess({
          state: {
            session: {
              ...(await access.captureState()).session!,
              providerName: "other-provider",
            },
          },
        });
        const switchedOpen = vi.spyOn(switched.access, "open");
        await hydrate(switched.ctx, [image]);
        expect(switchedOpen).toHaveBeenCalledTimes(1);

        await access.delete!();
        expect((await hydrate(ctx, [image]))[0]?.content).toEqual([fileNotFound(image)]);

        const ended = await openAccess({ state: null });
        const second = await stageInSession(ended.ctx, png("ended.png", bytes));
        await ended.access.end("completed");
        expect((await hydrate(ended.ctx, [second]))[0]?.content).toEqual([fileNotFound(second)]);

        const legacy = await openAccess({
          state: {
            session: {
              providerName: "test-attachment-cache",
              state: null,
              stateProtocolVersion: 1,
            },
          },
        });
        const third = await stageElsewhere(getBacking(), png("legacy.png", bytes));
        await hydrate(legacy.ctx, [third]);
        const absent = await openAccess({ state: { session: null } });
        const absentOpen = vi.spyOn(absent.access, "open");
        await hydrate(absent.ctx, [third]);
        expect(absentOpen).toHaveBeenCalledTimes(1);

        const gone = await openAccess({ state: await legacy.access.captureState() });
        failResume = true;
        await expect(gone.access.get()).resolves.not.toBeNull();
        failResume = false;
        await getBacking().session.removePath({ path: dirname(third.filename!), recursive: true });
        expect((await hydrate(legacy.ctx, [third]))[0]?.content).toEqual([fileNotFound(third)]);
      },
      {
        onResume: () => {
          if (failResume) throw new SandboxSessionGoneError("gone");
        },
      },
    );
  });

  it("shares cache invalidation scope between parent and subagent across both directions (#6920)", async () => {
    await withEnsuredSandbox("ses_parent_6920", async ({ access, ctx, openAccess }) => {
      const parentImage = await stageInSession(ctx, png("parent.png", pngBytes(32, 32, 64)));
      const child = await openAccess({ contextSessionId: "ses_child_6920", ownsSandbox: false });
      const childSandbox = (await child.access.get())!;
      await childSandbox.removePath({ path: dirname(parentImage.filename!), recursive: true });
      expect((await hydrate(ctx, [parentImage]))[0]?.content).toEqual([fileNotFound(parentImage)]);

      const childImage = await stageInSession(child.ctx, png("child.png", pngBytes(16, 16, 64)));
      const parentSandbox = (await access.get())!;
      await parentSandbox.removePath({ path: dirname(childImage.filename!), recursive: true });
      expect((await hydrate(child.ctx, [childImage]))[0]?.content).toEqual([
        fileNotFound(childImage),
      ]);
    });
  });

  it("drops in-flight cache fill on target mutation without interfering with other sessions (#6920)", async () => {
    await withEnsuredSandbox("ses_race_6920", async ({ access, ctx, getBacking }) => {
      const bytes = pngBytes(32, 32, 64);
      const raced = await stageElsewhere(getBacking(), png("race.png", bytes));
      const liveSandbox = (await access.get())!;

      const originalReadFile = getBacking().connection.readFile;
      const readSpy = vi.spyOn(getBacking().connection, "readFile");
      let releaseRead!: () => void;
      const pauseNextRead = () =>
        new Promise<void>((resolve) => {
          readSpy.mockImplementationOnce(async (options) => {
            const snapshot = await originalReadFile(options);
            resolve();
            await new Promise<void>((done) => {
              releaseRead = done;
            });
            return snapshot;
          });
        });

      const firstStarted = pauseNextRead();
      const inFlight = hydrate(ctx, [raced]);
      await firstStarted;
      const removePromise = liveSandbox.removePath({
        path: dirname(raced.filename!),
        recursive: true,
      });
      releaseRead();
      await Promise.all([inFlight, removePromise]);
      expect((await inFlight)[0]?.content).toEqual([
        { text: `Attached file ${raced.filename} (image/png)`, type: "text" },
        { ...raced, data: bytes, mediaType: "image/png" },
      ]);
      expect((await hydrate(ctx, [raced]))[0]?.content).toEqual([fileNotFound(raced)]);

      const isolated = await stageElsewhere(getBacking(), png("isolated.png", bytes));
      const secondStarted = pauseNextRead();
      const isolatedRead = hydrate(ctx, [isolated]);
      await secondStarted;
      await liveSandbox.writeTextFile({ content: "unrelated", path: "notes.txt" });
      await withEnsuredSandbox("ses_other_6920", async ({ access: otherAccess }) => {
        await (await otherAccess.get())!.run({ command: "echo hi" });
      });
      releaseRead();
      await isolatedRead;

      readSpy.mockClear();
      expect((await hydrate(ctx, [isolated]))[0]?.content).toEqual([
        { text: `Attached file ${isolated.filename} (image/png)`, type: "text" },
        { ...isolated, data: bytes, mediaType: "image/png" },
      ]);
      expect(readSpy).not.toHaveBeenCalled();
    });
  });
});

describe("moveToolResultFilesToUserMessages", () => {
  it("moves tool-result files into a user message after the tool results", () => {
    const file = {
      data: { data: "iVBORw0KGgo=", type: "data" as const },
      filename: "chart.png",
      mediaType: "image/png",
      type: "file" as const,
    };
    const messages: ModelMessage[] = [
      {
        content: [{ input: {}, toolCallId: "call-1", toolName: "render", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "content", value: [{ text: "Rendered.", type: "text" }, file] },
            toolCallId: "call-1",
            toolName: "render",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      { content: "It is a chart.", role: "assistant" },
    ];

    const moved = moveToolResultFilesToUserMessages(messages);

    expect(moved.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    expect(moved[1]?.content).toEqual([
      {
        output: {
          type: "content",
          value: [
            { text: "Rendered.", type: "text" },
            { text: "Attached file chart.png (image/png) follows this tool result.", type: "text" },
          ],
        },
        toolCallId: "call-1",
        toolName: "render",
        type: "tool-result",
      },
    ]);
    expect(moved[2]?.content).toEqual([
      { text: "Files returned by the preceding tool results:", type: "text" },
      file,
    ]);
  });
});
