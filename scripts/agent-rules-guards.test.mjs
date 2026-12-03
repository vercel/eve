import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  checkRule70EveRuntimeDependencies,
  checkRule71TemplateVersionParity,
  checkRule72ExtensionBoundaries,
  checkRule73DocsAppInvariants,
  validateChangesetPackagePrivacy,
  validateResearchStatus,
} from "./agent-rules-guards.mjs";

async function withRepo(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "eve-agent-rules-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content, null, 2));
    }
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rule 70 rejects extra eve runtime dependencies and non-private bundled extensions", async () => {
  await withRepo(
    {
      "packages/eve/package.json": {
        name: "eve",
        dependencies: { nitro: "1.0.0", rolldown: "1.0.0", undici: "1.0.0", lodash: "4.17.21" },
      },
      "packages/eve-code/package.json": { name: "@eve/code" },
    },
    async (root) => {
      const violations = await checkRule70EveRuntimeDependencies(root);
      assert.equal(violations.length, 2);
      assert.ok(violations.some((v) => v.message.includes('"lodash"')));
      assert.ok(violations.some((v) => v.file === "packages/eve-code/package.json"));
    },
  );
});

test("rule 71 enforces template packageManager and uniform published eve versions", async () => {
  await withRepo(
    {
      "package.json": { packageManager: "pnpm@12.21.0" },
      "apps/templates/a/package.json": {
        packageManager: "pnpm@12.21.0",
        dependencies: { eve: "1.2.0" },
      },
      "apps/templates/b/package.json": {
        packageManager: "pnpm@11.0.0",
        dependencies: { eve: "1.1.0" },
      },
      "apps/templates/c/package.json": {
        packageManager: "pnpm@12.21.0",
        dependencies: { eve: "1.2.0" },
      },
      "apps/templates/c/daemon/package.json": {
        dependencies: { eve: "workspace:*" },
      },
    },
    async (root) => {
      const violations = await checkRule71TemplateVersionParity(root);
      assert.equal(violations.length, 3);
      assert.ok(
        violations.some(
          (v) => v.file === "apps/templates/b/package.json" && v.message.includes("packageManager"),
        ),
      );
      assert.ok(
        violations.some(
          (v) => v.file === "apps/templates/b/package.json" && v.message.includes("1.1.0"),
        ),
      );
      assert.ok(
        violations.some(
          (v) =>
            v.file === "apps/templates/c/daemon/package.json" && v.message.includes("workspace:*"),
        ),
      );
    },
  );
});

test("rule 72 enforces extension package boundaries", async () => {
  await withRepo(
    {
      "packages/eve-board/extension/lib/watches.ts": 'import { Board } from "@vercel/board";\n',
      "packages/eve-board/extension/lib/client.ts": 'import { Board } from "@vercel/board";\n',
      "packages/eve-video/extension/lib/engine.ts": 'import { put } from "@vercel/blob";\n',
      "packages/eve-video/extension/lib/storage/vercel-blob.ts":
        'import { put } from "@vercel/blob";\n',
      "packages/eve-agent-desktop/extension/lib/sandbox.ts":
        'import { x } from "../tools/click.js";\n',
      "packages/eve-custom-skills/extension/lib/lifecycle.ts":
        'import { doc } from "./document-repository.ts";\n',
      "packages/eve-code/extension/lib/bad.ts":
        'import { x } from "eve/extensions/computer-use";\n',
      "packages/eve-git/extension/bad.test.ts": "export const x = 1;\n",
      "packages/eve-video/extension/lib/priv.ts": 'import { y } from "eve/internal/secret";\n',
    },
    async (root) => {
      const violations = await checkRule72ExtensionBoundaries(root);
      const files = new Set(violations.map((v) => v.file));
      assert.deepEqual(
        files,
        new Set([
          "packages/eve-board/extension/lib/watches.ts",
          "packages/eve-video/extension/lib/engine.ts",
          "packages/eve-agent-desktop/extension/lib/sandbox.ts",
          "packages/eve-custom-skills/extension/lib/lifecycle.ts",
          "packages/eve-code/extension/lib/bad.ts",
          "packages/eve-git/extension/bad.test.ts",
          "packages/eve-video/extension/lib/priv.ts",
        ]),
      );
    },
  );
});

test("rule 73 enforces apps/docs Geistdocs config and forbids dynamic segment exports", async () => {
  await withRepo(
    {
      "apps/docs/next.config.ts":
        'import { createMDX } from "fumadocs-mdx/next";\nexport default createMDX({});\n',
      "apps/docs/app/page.tsx":
        "export const revalidate = 60;\nexport default function Page() { return null; }\n",
    },
    async (root) => {
      const violations = await checkRule73DocsAppInvariants(root);
      assert.equal(violations.length, 4);
      assert.ok(
        violations.some(
          (v) => v.file === "apps/docs/app/page.tsx" && v.message.includes("revalidate"),
        ),
      );
    },
  );
});

test("rule 29 rejects private workspace packages in changesets and points bundled extensions to eve", () => {
  const priv = new Set(["@eve/custom-skills", "@eve/internal-tool"]);
  assert.equal(validateChangesetPackagePrivacy("eve", priv), null);
  const bundledErr = validateChangesetPackagePrivacy("@eve/custom-skills", priv);
  assert.ok(bundledErr && bundledErr.includes('target "eve"'));
  const otherErr = validateChangesetPackagePrivacy("@eve/internal-tool", priv);
  assert.ok(otherErr && otherErr.includes("not published to npm"));
});

test("rule 32 rejects status: implemented research plans", () => {
  assert.equal(validateResearchStatus("proposed"), null);
  assert.equal(validateResearchStatus("in-progress"), null);
  const err = validateResearchStatus("implemented");
  assert.ok(err && err.includes("delete shipped research plans"));
});
