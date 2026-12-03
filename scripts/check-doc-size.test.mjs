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

test("passes when files are within ceiling or at/below grandfathered exception", () => {
  withFixture(
    {
      "docs/small.md": "a".repeat(100),
      "docs/legacy.mdx": "b".repeat(500),
    },
    (dir) => {
      const { failures, checkedCount } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: 200,
        exceptions: { "legacy.mdx": 500 },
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
        exceptions: {},
      });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "monolith.mdx");
      assert.match(failures[0].issue, /exceeds the/);
    },
  );
});

test("normalizes CRLF line endings so Windows checkouts measure the same byte size", () => {
  const lines = Array.from({ length: 20 }, () => "123456789");
  const lf = `${lines.join("\n")}\n`; // 200 B
  const crlf = `${lines.join("\r\n")}\r\n`; // 220 B raw on disk
  withFixture(
    {
      "docs/windows.md": crlf,
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: Buffer.byteLength(lf, "utf8"),
        exceptions: {},
      });
      assert.deepEqual(failures, []);
    },
  );
});

test("rejects grandfathered files that grow past their exception", () => {
  withFixture(
    {
      "docs/legacy.mdx": "b".repeat(501),
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        maxBytes: 200,
        exceptions: { "legacy.mdx": 500 },
      });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "legacy.mdx");
      assert.match(failures[0].issue, /grandfathered doc grew/);
    },
  );
});
