import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { validateDocs } from "./check-docs.mjs";

function withFixture(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "eve-check-docs-"));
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

const page = (title, body, extraFrontmatter = "") =>
  `---\ntitle: "${title}"\ndescription: "${title} description"\n${extraFrontmatter}---\n\n${body}\n`;

test("passes when site-absolute and relative links resolve identically on site and disk", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["getting-started", "tools", "subagents"] }),
      "getting-started.mdx": page(
        "Getting Started",
        "See [Tools](./tools) and [Tasks](/docs/tools/tasks).",
      ),
      "tools/index.mdx": page(
        "Tools",
        "See [Tasks](/docs/tools/tasks) and [Subagents](/docs/subagents).",
      ),
      "tools/tasks.md": page("Tasks", "Back to [Getting Started](../getting-started)."),
      "subagents/index.mdx": page("Subagents", 'Read <a href="/docs/tools/tasks">Tasks</a>.'),
    },
    (dir) => {
      const { failures, validatedCount } = validateDocs(dir, {
        checkChannelHub: false,
        checkReadme: false,
      });
      assert.equal(validatedCount, 4);
      assert.deepEqual(failures, []);
    },
  );
});

test("rejects frontmatter url overrides that diverge from the filesystem path", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["tools", "getting-started"] }),
      "getting-started.mdx": page("Getting Started", "See [HITL](/docs/human-in-the-loop)."),
      "tools/human-in-the-loop.md": page("HITL", "Content.", "url: /human-in-the-loop\n"),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "tools/human-in-the-loop.md" &&
            f.issue.includes("diverges from filesystem path"),
        ),
      );
      assert.ok(
        failures.some(
          (f) => f.file === "getting-started.mdx" && f.issue.includes("broken filesystem link"),
        ),
      );
    },
  );
});

test("rejects relative links on index pages that fail filesystem resolution", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["subagents", "skills"] }),
      "skills.mdx": page("Skills", "Skill docs."),
      "subagents/index.mdx": page("Subagents", "Use a [skill](./skills) instead."),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "subagents/index.mdx" &&
            f.issue.includes("broken filesystem link") &&
            f.issue.includes("./skills"),
        ),
      );
    },
  );
});

test("rejects ambiguous relative links that resolve to different pages on disk vs site", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["tools", "other"] }),
      "other.md": page("Other", "Root other."),
      "tools/index.mdx": page("Tools", "See [Other](./other)."),
      "tools/other.md": page("Tools Other", "Nested other."),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "tools/index.mdx" &&
            f.issue.includes("ambiguous internal link") &&
            f.issue.includes("./other"),
        ),
      );
    },
  );
});

test("validates _parts/ includes and rejects relative or broken links inside partials", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["guide", "other"] }),
      "other.md": page("Other", "Other page."),
      "guide.md": page(
        "Guide",
        '[Valid part](./_parts/guide/ok.md "eve:include")\n\n[Bad part](./_parts/guide/bad.md "eve:include")',
      ),
      "_parts/guide/ok.md": "## OK\n\nSee [Other](/docs/other).\n",
      "_parts/guide/bad.md": "## Bad\n\nSee [Relative](./other) and [Missing](/docs/nope).\n",
      "_parts/guide/orphan.md": "## Orphan\n",
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "_parts/guide/bad.md" && f.issue.includes("relative link inside _parts/"),
        ),
      );
      assert.ok(
        failures.some((f) => f.file === "_parts/guide/bad.md" && f.issue.includes("/docs/nope")),
      );
      assert.ok(
        failures.some(
          (f) => f.file === "_parts/guide/orphan.md" && f.issue.includes("orphaned _parts/"),
        ),
      );
    },
  );
});

test("rejects broken JSX href links outside fenced code blocks", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["use-cases"] }),
      "use-cases.mdx": page(
        "Use Cases",
        '```tsx\n<a href="/docs/does-not-exist-in-code">ignored</a>\n```\n\n<a href="/docs/missing-page">broken</a>',
      ),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "use-cases.mdx");
      assert.match(failures[0].issue, /\/docs\/missing-page/);
    },
  );
});

test("validates related and prerequisites frontmatter paths", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["tools", "skills"] }),
      "skills.mdx": page("Skills", "Skill docs."),
      "tools.mdx": page(
        "Tools",
        "Tool docs.",
        "related:\n  - /docs/skills\n  - /docs/missing\nprerequisites: [/docs/skills, /docs/nope]\n",
      ),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.equal(failures.length, 2);
      assert.ok(failures.some((f) => f.file === "tools.mdx" && f.issue.includes("/docs/missing")));
      assert.ok(failures.some((f) => f.file === "tools.mdx" && f.issue.includes("/docs/nope")));
    },
  );
});
