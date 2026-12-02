import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkDocSizes, ratchetBaseline } from "./check-doc-size.mjs";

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

test("passes when all files are within ceiling or at/below grandfathered baseline", () => {
  withFixture(
    {
      "docs/small.md": "a".repeat(100),
      "docs/legacy.mdx": "b".repeat(500),
    },
    (dir) => {
      const { failures, checkedCount } = checkDocSizes({
        docsDir: join(dir, "docs"),
        baseline: { "legacy.mdx": 500 },
        maxBytes: 200,
      });
      assert.equal(checkedCount, 2);
      assert.deepEqual(failures, []);
    },
  );
});

test("rejects new or unbaselined files exceeding maxBytes", () => {
  withFixture(
    {
      "docs/monolith.mdx": "x".repeat(250),
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        baseline: {},
        maxBytes: 200,
      });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "monolith.mdx");
      assert.match(failures[0].issue, /exceeds the/);
    },
  );
});

test("rejects grandfathered files that grow past their recorded byte count", () => {
  withFixture(
    {
      "docs/legacy.mdx": "b".repeat(501),
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        baseline: { "legacy.mdx": 500 },
        maxBytes: 200,
      });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "legacy.mdx");
      assert.match(failures[0].issue, /grandfathered doc grew/);
    },
  );
});

test("flags stale baseline entries once a file shrinks below maxBytes or is removed", () => {
  withFixture(
    {
      "docs/shrunk.md": "a".repeat(150),
    },
    (dir) => {
      const { failures } = checkDocSizes({
        docsDir: join(dir, "docs"),
        baseline: { "shrunk.md": 400, "deleted.md": 300 },
        maxBytes: 200,
      });
      assert.equal(failures.length, 2);
      assert.ok(failures.some((f) => f.file === "shrunk.md" && f.issue.includes("--ratchet")));
      assert.ok(
        failures.some((f) => f.file === "deleted.md" && f.issue.includes("no longer exists")),
      );
    },
  );
});

test("ratchetBaseline lowers shrunk entries, drops compliant/deleted entries, and never raises", () => {
  withFixture(
    {
      "docs/shrunk-still-over.md": "a".repeat(300),
      "docs/shrunk-under.md": "a".repeat(150),
      "docs/grew.md": "a".repeat(600),
      "baseline.json": JSON.stringify({
        _description: "test baseline",
        maxBytes: 200,
        files: {
          "shrunk-still-over.md": 450,
          "shrunk-under.md": 400,
          "grew.md": 500,
          "deleted.md": 350,
        },
      }),
    },
    (dir) => {
      const baselinePath = join(dir, "baseline.json");
      const next = ratchetBaseline({
        docsDir: join(dir, "docs"),
        baselinePath,
        maxBytes: 200,
      });
      assert.deepEqual(next, {
        "grew.md": 500,
        "shrunk-still-over.md": 300,
      });
      const written = JSON.parse(readFileSync(baselinePath, "utf8"));
      assert.deepEqual(written.files, next);
    },
  );
});
