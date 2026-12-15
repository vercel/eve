import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkDocSizes } from "./check-doc-size.mjs";

function withFixture(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "eve-doc-size-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(dir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("passes when all files are within ceiling", () => {
  withFixture(
    {
      "docs/small.md": "a".repeat(100),
      "docs/_parts/part.mdx": "b".repeat(200),
    },
    (dir) => {
      const { failures, checkedCount } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: 200,
      });
      assert.equal(checkedCount, 2);
      assert.deepEqual(failures, []);
    },
  );
});

test("rejects files exceeding maxBytes", () => {
  withFixture(
    {
      "docs/monolith.mdx": "x".repeat(250),
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: 200,
      });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "monolith.mdx");
      assert.match(failures[0].issue, /exceeds the/);
    },
  );
});

test("counts UTF-8 bytes rather than characters", () => {
  withFixture({ "docs/plain.md": "cafe", "docs/accent.md": "café" }, (dir) => {
    const { failures } = checkDocSizes({ docsDir: join(dir, "docs"), maxBytes: 4 });
    assert.equal(failures.length, 1);
    assert.equal(failures[0].file, "accent.md");
  });
});

test("normalizes CRLF line endings so Windows checkouts measure the same byte size", () => {
  const lines = Array.from({ length: 20 }, () => "123456789");
  const lf = `${lines.join("\n")}\n`;
  const crlf = `${lines.join("\r\n")}\r\n`;
  withFixture(
    {
      "docs/windows.md": crlf,
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: Buffer.byteLength(lf, "utf8"),
      });
      assert.deepEqual(failures, []);
    },
  );
});
