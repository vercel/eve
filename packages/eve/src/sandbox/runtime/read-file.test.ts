import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import { executeReadFileOnSandbox } from "#sandbox/runtime/read-file.js";
import { MAX_LINE_LENGTH, MAX_OUTPUT_BYTES } from "#sandbox/runtime/truncate-output.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import { stageToolResultMedia } from "#execution/attachments/staging.js";
import { decodeSandboxRef, INLINE_PDF_MAX_BYTES } from "#shared/attachments/sandbox-refs.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { readFile } from "#tools/provided/read-file.js";
import { toolOutputContext } from "#testing/tool-output-context.js";

function sandboxContext(sandbox: ReturnType<typeof mockSandbox>): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SandboxKey, sandbox.access);
  return ctx;
}

function toolResultMessage(file: Record<string, unknown>): ModelMessage {
  return {
    content: [
      {
        output: { type: "content", value: [file] },
        toolCallId: "call-1",
        toolName: "browser_screenshot",
        type: "tool-result",
      },
    ],
    role: "tool",
  } as ModelMessage;
}

function stagedPath(message: ModelMessage | undefined): string | undefined {
  const part = message?.role === "tool" ? message.content[0] : undefined;
  const file =
    part?.type === "tool-result" && part.output.type === "content"
      ? part.output.value[0]
      : undefined;
  return file?.type === "file" && file.data.type === "url"
    ? decodeSandboxRef(file.data.url).path
    : undefined;
}

describe("read_file images", () => {
  it.each(["chart.png", "chart", "chart.bin", "chart.jpg"])(
    "keeps image bytes out of raw output and shows %s with its detected media type",
    async (filename) => {
      const png = pngBytes(32, 32, 64);
      const sandbox = mockSandbox();
      const path = `/workspace/${filename}`;
      await sandbox.session.writeBinaryFile({ content: png, path });

      const output = await executeReadFileOnSandbox(sandbox.session, {
        filePath: path,
      });
      const modelOutput = await readFile.toModelOutput?.(
        output,
        toolOutputContext("read_file", "call_1", { sandbox: sandbox.access }),
      );

      expect(output.file).toEqual({
        height: 32,
        mediaType: "image/png",
        size: png.byteLength,
        width: 32,
      });
      expect(modelOutput).toEqual({
        type: "content",
        value: [
          { text: `Image ${path} (image/png, ${png.byteLength} bytes).`, type: "text" },
          {
            data: { data: png.toString("base64"), type: "data" },
            filename,
            mediaType: "image/png",
            type: "file",
          },
        ],
      });
    },
  );

  it("reopens a nameless tool image from the path its compaction stub names", async () => {
    const png = pngBytes(16, 16);
    const sandbox = mockSandbox();

    const sandboxCtx = sandboxContext(sandbox);
    const [message] = await stageToolResultMedia(
      [
        toolResultMessage({
          data: { data: png.toString("base64"), type: "data" },
          mediaType: "image/png",
          type: "file",
        }),
      ],
      sandboxCtx,
    );
    const path = stagedPath(message) ?? "";

    expect(path).toMatch(/^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\/file-[0-9a-f]{16}\.png$/);
    const output = await executeReadFileOnSandbox(sandbox.session, { filePath: path });
    expect(output.file).toMatchObject({ mediaType: "image/png" });
  });

  it.each([
    ["JPEG", Buffer.from([255, 216, 255, 217]), "image/jpeg"],
    ["GIF87a", Buffer.from("GIF87a\x01\0\x01\0", "latin1"), "image/gif"],
    ["GIF89a", Buffer.from("GIF89a\x01\0\x01\0", "latin1"), "image/gif"],
    ["WebP", Buffer.from("RIFF\0\0\0\0WEBP"), "image/webp"],
  ])("detects %s without a filename suffix", async (_label, bytes, mediaType) => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({ path: "/workspace/image", content: bytes });
    const output = await executeReadFileOnSandbox(sandbox.session, {
      filePath: "/workspace/image",
    });
    expect(output.file).toMatchObject({ mediaType, size: bytes.byteLength });
  });

  it("reads text with an image suffix using normal pagination", async () => {
    const sandbox = mockSandbox();
    await sandbox.session.writeTextFile({
      path: "/workspace/notes.png",
      content: "hello\nworld\n",
    });
    const output = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/notes.png", limit: 1 }),
    );
    expect(output).toEqual({
      content: "1: hello",
      nextOffset: 2,
      path: "/workspace/notes.png",
      totalLines: 2,
      truncated: true,
    });
  });

  it.each([
    ["an empty file", ""],
    ["a truncated WebP header", "RIFF"],
    ["text that starts with a GIF signature", "GIF89a is the most common GIF version.\n"],
  ])("reads %s as text", async (_label, content) => {
    const sandbox = mockSandbox();
    await sandbox.session.writeTextFile({ path: "/workspace/file", content });
    const output = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/file" }),
    );
    expect(output.file).toBeUndefined();
    expect(output.totalLines).toBe(content === "" ? 0 : 1);
  });

  it("rejects unsupported binary files instead of rendering them as images", async () => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({
      path: "/workspace/audio.png",
      content: Buffer.from("RIFF\0\0\0\0WAVE"),
    });
    await expect(
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/audio.png" }),
    ).rejects.toThrow("binary file");
  });

  it("withholds an image replaced between execute and toModelOutput", async () => {
    const sandbox = mockSandbox();
    const path = "/workspace/chart.png";
    await sandbox.session.writeBinaryFile({ content: pngBytes(8, 8), path });
    const output = await executeReadFileOnSandbox(sandbox.session, { filePath: path });

    await sandbox.session.writeBinaryFile({ content: pngBytes(8, 8, 1024), path });
    const modelOutput = await readFile.toModelOutput?.(
      output,
      toolOutputContext("read_file", "call_1", { sandbox: sandbox.access }),
    );

    expect(modelOutput).toEqual({
      type: "text",
      value: `${output.content} The file changed after it was read; read it again.`,
    });
  });

  it("rejects images wider than providers accept", async () => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({
      content: pngBytes(8001, 10),
      path: "/workspace/wide.png",
    });

    await expect(
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/wide.png" }),
    ).rejects.toThrow("8001x10 pixels");
  });

  it.each(["photo.png", "photo"])("rejects oversized images named %s", async (filename) => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({
      content: pngBytes(4000, 4000, 3 * 1024 * 1024),
      path: `/workspace/${filename}`,
    });

    await expect(
      executeReadFileOnSandbox(sandbox.session, { filePath: `/workspace/${filename}` }),
    ).rejects.toThrow("read_file shows images up to 3 MiB");
  });
});

describe("read_file PDFs", () => {
  const pdf = Buffer.from(
    "%PDF-1.4\n%\xe2\xe3\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page>>endobj\n%%EOF\n",
    "latin1",
  );

  it("shows a PDF to the model as a file, whatever its name", async () => {
    const sandbox = mockSandbox();
    const path = "/workspace/.eve/attachments/abc/report";
    await sandbox.session.writeBinaryFile({ content: pdf, path });

    const output = await executeReadFileOnSandbox(sandbox.session, { filePath: path });
    const modelOutput = await readFile.toModelOutput?.(
      output,
      toolOutputContext("read_file", "call_1", { sandbox: sandbox.access }),
    );

    expect(output.file).toEqual({ mediaType: "application/pdf", pages: 1, size: pdf.byteLength });
    expect(modelOutput).toEqual({
      type: "content",
      value: [
        { text: `PDF ${path} (application/pdf, ${pdf.byteLength} bytes, 1 page).`, type: "text" },
        {
          data: { data: pdf.toString("base64"), type: "data" },
          filename: "report",
          mediaType: "application/pdf",
          type: "file",
        },
      ],
    });
  });

  it("reads text that mentions the PDF header as text", async () => {
    const sandbox = mockSandbox();
    const content = "# Notes\nEvery PDF starts with %PDF- followed by its version.\n";
    await sandbox.session.writeTextFile({ content, path: "/workspace/notes.md" });

    const output = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/notes.md" }),
    );

    expect(output.file).toBeUndefined();
    expect(output.totalLines).toBe(2);
  });

  it("rejects PDFs over 20 MiB", async () => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({
      content: Buffer.concat([pdf, Buffer.alloc(20 * 1024 * 1024)]),
      path: "/workspace/big.pdf",
    });

    await expect(
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/big.pdf" }),
    ).rejects.toThrow("read_file shows PDFs up to 20 MiB");
  });
});

describe("read_file size limit", () => {
  function endlessFileSession() {
    const chunk = new Uint8Array(64 * 1024);
    let delivered = 0;
    let canceled = false;
    const session = createConnectionSession({
      readFile: async () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            delivered += chunk.byteLength;
            controller.enqueue(chunk);
          },
          cancel() {
            canceled = true;
          },
        }),
      removePath: async () => {},
      spawn: async () => {
        throw new Error("spawn is not used");
      },
      stop: async () => {},
      writeFiles: async () => {},
    });
    return {
      session,
      stats: () => ({ canceled, delivered }),
    };
  }

  it("stops reading an endless file at the size limit instead of buffering all of it", async () => {
    const { session, stats } = endlessFileSession();

    await expect(executeReadFileOnSandbox(session, { filePath: "/dev/zero" })).rejects.toThrow(
      `read_file reads files up to ${INLINE_PDF_MAX_BYTES / (1024 * 1024)} MiB`,
    );

    expect(stats().canceled).toBe(true);
    expect(stats().delivered).toBeLessThan(INLINE_PDF_MAX_BYTES + 1024 * 1024);
  });

  it("still reads a text file at exactly the size limit", async () => {
    const sandbox = mockSandbox();
    await sandbox.session.writeBinaryFile({
      content: Buffer.alloc(INLINE_PDF_MAX_BYTES, "a"),
      path: "/workspace/at-limit.log",
    });

    const output = await executeReadFileOnSandbox(sandbox.session, {
      filePath: "/workspace/at-limit.log",
    });
    expect(output.totalLines).toBe(1);
    expect(output.truncated).toBe(true);
    expect(output.nextOffset).toBeUndefined();
  });
});

describe("read_file text model output", () => {
  it("renders text files as plain text in toModelOutput, resolves ~/ paths, and falls back to JSON for extra fields", async () => {
    const sandbox = mockSandbox({
      commands: {
        [`printf '%s\\n' "$HOME"`]: { exitCode: 0, stderr: "", stdout: "/home/alice\n" },
      },
      initialFiles: {
        "/home/alice/code.ts": 'const s = "hi\\n";\nconst n = 2;\nconst z = 3;\n',
        "/workspace/empty.txt": "",
      },
    });

    const full = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "~/code.ts" }),
    );
    const sliced = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "~/code.ts", limit: 2 }),
    );
    const empty = await contextStorage.run(sandboxContext(sandbox), () =>
      executeReadFileOnSandbox(sandbox.session, { filePath: "/workspace/empty.txt" }),
    );

    expect(await readFile.toModelOutput?.(full, toolOutputContext("read_file", "call_1"))).toEqual({
      type: "text",
      value: '1: const s = "hi\\n";\n2: const n = 2;\n3: const z = 3;',
    });
    expect(
      await readFile.toModelOutput?.(sliced, toolOutputContext("read_file", "call_2")),
    ).toEqual({
      type: "text",
      value:
        '1: const s = "hi\\n";\n2: const n = 2;\n[Truncated: showing through line 2 of 3. Use offset=3 to read more.]',
    });
    expect(await readFile.toModelOutput?.(empty, toolOutputContext("read_file", "call_3"))).toEqual(
      {
        type: "text",
        value: "[/workspace/empty.txt: empty file]",
      },
    );
    const wrapped = { ...full, extraField: "keep-me" };
    expect(
      await readFile.toModelOutput?.(wrapped as never, toolOutputContext("read_file", "call_4")),
    ).toEqual({
      type: "json",
      value: wrapped,
    });
  });

  it("reports truncated=true without nextOffset when a returned line exceeds MAX_LINE_LENGTH", async () => {
    const sandbox = mockSandbox({
      initialFiles: {
        "/workspace/long-line.json": `{"payload":"${"a".repeat(MAX_LINE_LENGTH + 500)}"}`,
      },
    });

    const output = await executeReadFileOnSandbox(sandbox.session, {
      filePath: "/workspace/long-line.json",
    });
    expect(output.totalLines).toBe(1);
    expect(output.truncated).toBe(true);
    expect(output.nextOffset).toBeUndefined();
    expect(output.content).toContain(" [truncated]");

    const modelOutput = await readFile.toModelOutput?.(
      output,
      toolOutputContext("read_file", "call_long"),
    );
    expect(modelOutput).toEqual({
      type: "text",
      value:
        `${output.content}\n` +
        `[Truncated: one or more lines exceeded ${MAX_LINE_LENGTH} characters (showing through line 1 of 1).]`,
    });
  });

  it("does not mark a page truncated when a long line falls after the byte cap", async () => {
    const fillerCount = Math.floor(MAX_OUTPUT_BYTES / 100);
    const shortLines = Array.from(
      { length: fillerCount },
      (_, i) => `${String(i).padStart(4, "0")}-${"x".repeat(90)}`,
    );
    const tailLine = "short-tail";
    const sandbox = mockSandbox({
      initialFiles: {
        "/workspace/mixed.txt": [...shortLines, "z".repeat(MAX_LINE_LENGTH + 100), tailLine].join(
          "\n",
        ),
      },
    });

    const first = await executeReadFileOnSandbox(sandbox.session, {
      filePath: "/workspace/mixed.txt",
    });
    expect(first.truncated).toBe(true);
    expect(first.nextOffset).toBeDefined();

    const last = await executeReadFileOnSandbox(sandbox.session, {
      filePath: "/workspace/mixed.txt",
      offset: shortLines.length + 2,
    });
    expect(last.truncated).toBe(false);
    expect(last.nextOffset).toBeUndefined();
    expect(last.content).toBe(`${shortLines.length + 2}: ${tailLine}`);
  });
});
