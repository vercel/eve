import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { turbopackAdditionalRoots } from "./turbopack-roots.mjs";

const repoRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

function withTempDir(run) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "eve-turbopack-roots-")));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test("returns the global virtual store root when next resolves inside pnpm's links layout", () => {
  withTempDir((dir) => {
    const storeRoot = join(dir, "store", "links");
    const nextTarget = join(storeRoot, "@", "next", "16.4.6", "deadbeef", "node_modules", "next");
    mkdirSync(nextTarget, { recursive: true });
    const appDir = join(dir, "app");
    mkdirSync(join(appDir, "node_modules"), { recursive: true });
    symlinkSync(nextTarget, join(appDir, "node_modules", "next"));

    assert.deepEqual(turbopackAdditionalRoots(appDir), {
      pnpmGlobalVirtualStore: { path: storeRoot },
    });
  });
});

test("returns no roots when next resolves inside the repository, even through a symlink", () => {
  withTempDir((dir) => {
    const repoSymlink = join(dir, "repo-link");
    symlinkSync(repoRoot, repoSymlink);
    const appDir = join(dir, "app");
    mkdirSync(join(appDir, "node_modules"), { recursive: true });
    symlinkSync(join(repoSymlink, "scripts"), join(appDir, "node_modules", "next"));

    assert.deepEqual(turbopackAdditionalRoots(appDir), {});
  });
});

test("returns no roots when next points to an external directory outside pnpm's global store layout", () => {
  withTempDir((dir) => {
    const localCheckout = join(dir, "next.js", "packages", "next");
    mkdirSync(localCheckout, { recursive: true });
    const appDir = join(dir, "app");
    mkdirSync(join(appDir, "node_modules"), { recursive: true });
    symlinkSync(localCheckout, join(appDir, "node_modules", "next"));

    assert.deepEqual(turbopackAdditionalRoots(appDir), {});
  });
});
