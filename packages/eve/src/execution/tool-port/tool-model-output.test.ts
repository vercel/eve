import { describe, expect, it } from "vitest";

import { toolOutput, toolOutputPart } from "#tools/model-output-builders.js";
import {
  normalizeToolJsonOutput,
  normalizeToolModelOutput,
} from "#execution/tool-port/tool-model-output.js";

function normalize(output: unknown): unknown {
  return normalizeToolModelOutput({ output, toolCallId: "call_1", toolName: "screenshot" });
}

describe("normalizeToolJsonOutput", () => {
  it("normalizes top-level undefined to null", () => {
    expect(
      normalizeToolJsonOutput({ boundary: "execute", output: undefined, toolName: "echo" }),
    ).toBeNull();
  });

  it("rejects non-JSON-serializable values with the boundary in the error", () => {
    expect(() =>
      normalizeToolJsonOutput({
        boundary: "execute",
        output: { now: new Date("2026-01-02T03:04:05.000Z") },
        toolCallId: "call_timestamp",
        toolName: "timestamp",
      }),
    ).toThrow(
      'Tool "timestamp" call "call_timestamp" returned a non-JSON-serializable result. ' +
        "Expected a JSON-serializable value.",
    );
  });
});

describe("normalizeToolModelOutput", () => {
  it("normalizes a content output of text and file parts into the AI SDK shape", () => {
    const pixel =
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PQQkAAAgAsetfWiP4FgYrsKZeS0BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgsqnc8OJg6Ln3AAAAAElFTkSuQmCC";

    expect(
      normalize({
        type: "content",
        value: [
          { type: "text", text: "Screenshot:" },
          {
            type: "file",
            data: { type: "data", data: pixel },
            mediaType: "image/png",
            filename: "pixel.png",
          },
        ],
      }),
    ).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Screenshot:" },
        {
          type: "file",
          data: { type: "data", data: pixel },
          mediaType: "image/png",
          filename: "pixel.png",
        },
      ],
    });
  });

  it("accepts outputs built with the toolOutput builders", () => {
    expect(normalize(toolOutput.text("visible"))).toEqual({ type: "text", value: "visible" });
    expect(normalize(toolOutput.json({ summary: "ok" }))).toEqual({
      type: "json",
      value: { summary: "ok" },
    });
    expect(
      normalize(
        toolOutput.content([
          toolOutputPart.text("Screenshot:"),
          toolOutputPart.file("aGVsbG8=", { mediaType: "image/png" }),
        ]),
      ),
    ).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Screenshot:" },
        { type: "file", data: { type: "data", data: "aGVsbG8=" }, mediaType: "image/png" },
      ],
    });
  });

  it("parses https file URLs into the AI SDK's URL shape", () => {
    const url = "https://bucket.example.com/report.pdf?X-Amz-Signature=abc";

    expect(
      normalize(
        toolOutput.content([
          toolOutputPart.fileUrl(url, { mediaType: "application/pdf", filename: "report.pdf" }),
        ]),
      ),
    ).toEqual({
      type: "content",
      value: [
        {
          type: "file",
          data: { type: "url", url: new URL(url) },
          mediaType: "application/pdf",
          filename: "report.pdf",
        },
      ],
    });
  });

  it.each([
    ["http URL", "http://minio.internal/a.pdf?X-Amz-Signature=secret", /received a http: URL/u],
    [
      "sandbox ref",
      "eve-sandbox:/workspace/.eve/attachments/a.pdf",
      /received a eve-sandbox: URL/u,
    ],
    ["data URL", "data:application/pdf;base64,aGVsbG8=", /received a data: URL/u],
    ["relative path", "/workspace/a.pdf", /received a value that is not a URL/u],
  ])("rejects a file url that is a %s without echoing it", (_label, url, expected) => {
    let error: unknown;
    try {
      normalize({
        type: "content",
        value: [{ type: "file", data: { type: "url", url }, mediaType: "application/pdf" }],
      });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(expected);
    expect(String(error)).not.toContain(url);
  });

  it.each([
    [
      "raw Uint8Array payload",
      { type: "data", data: new Uint8Array([1, 2, 3]) },
      /base64 string, received raw bytes/u,
    ],
    ["raw untagged bytes", new Uint8Array([1, 2, 3]), /base64 string, received raw bytes/u],
    [
      "reference file-data tag",
      { type: "reference", reference: "file_abc" },
      /"reference" is not supported yet/u,
    ],
    ["text file-data tag", { type: "text", text: "inline" }, /"text" is not supported yet/u],
    ["untagged string data", "aGVsbG8=", /expected object, received string at "value\[0\]\.data"/u],
  ] as const)("rejects content file parts with %s", (_label, data, expected) => {
    expect(() =>
      normalize({ type: "content", value: [{ type: "file", data, mediaType: "image/png" }] }),
    ).toThrow(expected);
  });

  it("rejects empty content part arrays with the toModelOutput error identity", () => {
    expect(() => normalize({ type: "content", value: [] })).toThrow(
      'Tool "screenshot" call "call_1" returned a non-JSON-serializable model output. ' +
        'Too small: expected array to have >=1 items at "value"',
    );
  });

  it("rejects unknown content part types", () => {
    expect(() =>
      normalize({
        type: "content",
        value: [{ type: "media", data: "aGVsbG8=", mediaType: "image/png" }],
      }),
    ).toThrow(/Invalid discriminator value. Expected 'text' \| 'file' at "value\[0\]\.type"/u);
  });

  it("rejects unknown output types", () => {
    expect(() => normalize({ type: "markdown", value: "# nope" })).toThrow(
      /Invalid discriminator value. Expected 'text' \| 'error-text' \| 'json' \| 'content' at "type"/u,
    );
  });

  it("strips extra keys from top-level outputs, content parts, and file data", () => {
    for (const [input, expected] of [
      [
        { type: "text", value: "ok", extra: 1 },
        { type: "text", value: "ok" },
      ],
      [
        { type: "error-text", value: "bad", extra: 1 },
        { type: "error-text", value: "bad" },
      ],
      [
        { type: "json", value: { a: 1 }, extra: 1 },
        { type: "json", value: { a: 1 } },
      ],
      [
        {
          type: "content",
          extra: 1,
          value: [
            { type: "text", text: "hi", extra: 2 },
            {
              type: "file",
              data: { type: "data", data: "aGVsbG8=", extra: 3 },
              mediaType: "image/png",
              filename: "a.png",
              extra: 4,
            },
            {
              type: "file",
              data: { type: "url", url: "https://example.com/a.pdf", extra: 5 },
              mediaType: "application/pdf",
              extra: 6,
            },
          ],
        },
        {
          type: "content",
          value: [
            { type: "text", text: "hi" },
            {
              type: "file",
              data: { type: "data", data: "aGVsbG8=" },
              mediaType: "image/png",
              filename: "a.png",
            },
            {
              type: "file",
              data: { type: "url", url: new URL("https://example.com/a.pdf") },
              mediaType: "application/pdf",
            },
          ],
        },
      ],
    ] as const) {
      expect(normalize(input)).toEqual(expected);
    }
  });

  it("requires a value property on json outputs and rejects non-JSON values", () => {
    expect(() => normalize({ type: "json" })).toThrow();
    expect(normalize({ type: "json", value: undefined })).toEqual({ type: "json", value: null });
    expect(() => normalize({ type: "json", value: new Date("2026-01-02T03:04:05.000Z") })).toThrow(
      /JSON-serializable/u,
    );
  });

  it("rejects malformed shapes, sparse arrays, invalid file metadata, and raw binary bytes", () => {
    const sparse: unknown[] = [];
    sparse[1] = { type: "text", text: "after hole" };
    const cases: readonly unknown[] = [
      null,
      [],
      { type: "text", value: 42 },
      { type: "content", value: "not-an-array" },
      { type: "content", value: sparse },
      {
        type: "content",
        value: [{ type: "file", data: { type: "data", data: "aGVsbG8=" }, mediaType: "" }],
      },
      {
        type: "content",
        value: [
          {
            type: "file",
            data: { type: "data", data: "aGVsbG8=" },
            mediaType: "image/png",
            filename: 123,
          },
        ],
      },
    ];
    for (const bad of cases) {
      expect(() => normalize(bad)).toThrow();
    }
    expect(() =>
      normalize({
        type: "content",
        value: [
          {
            type: "file",
            data: { type: "data", data: new ArrayBuffer(4) },
            mediaType: "image/png",
          },
        ],
      }),
    ).toThrow(/base64|raw bytes/u);
  });
});
