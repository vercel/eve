import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applyStagedRegistryOutputRequirements,
  materializeRegistryReleaseRequirements,
  materializeRegistryRequirements,
} from "./materialize-registry-release-requirements.mjs";

function registry() {
  return { items: [{ name: "channel/github", meta: { eve: { requires: ">=0.30.7" } } }] };
}

test("updates only staged requirements at the selected release version", () => {
  const result = materializeRegistryRequirements(
    registry(),
    { items: ["channel/github"] },
    "0.32.0",
  );
  assert.equal(result.items[0].meta.eve.requires, ">=0.32.0");
});

test("consumes staged requirements after materializing the release registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-registry-release-"));
  const registryPath = join(root, "registry.json");
  const requirementsPath = join(root, "requirements.json");
  const packagePath = join(root, "package.json");
  try {
    await Promise.all([
      writeFile(registryPath, JSON.stringify(registry())),
      writeFile(requirementsPath, JSON.stringify({ items: ["channel/github"] })),
      writeFile(packagePath, JSON.stringify({ version: "0.32.0" })),
    ]);
    await materializeRegistryReleaseRequirements({ packagePath, registryPath, requirementsPath });
    assert.equal(
      JSON.parse(await readFile(registryPath, "utf8")).items[0].meta.eve.requires,
      ">=0.32.0",
    );
    await assert.rejects(readFile(requirementsPath, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("does nothing when no staged requirements exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-registry-release-"));
  const registryPath = join(root, "registry.json");
  const requirementsPath = join(root, "missing.json");
  const packagePath = join(root, "package.json");
  try {
    await writeFile(registryPath, JSON.stringify(registry()));
    await materializeRegistryReleaseRequirements({ packagePath, registryPath, requirementsPath });
    assert.deepEqual(JSON.parse(await readFile(registryPath, "utf8")), registry());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("rejects an unknown staged registry item", () => {
  assert.throws(
    () => materializeRegistryRequirements(registry(), { items: ["channel/missing"] }, "0.32.0"),
    /unknown item/u,
  );
});

test("guards built public registry outputs with a strictly newer requirement until release", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-registry-output-"));
  const outputDir = join(root, "public", "r");
  const requirementsPath = join(root, "registry.staged-requirements.json");
  const packagePath = join(root, "package.json");
  const shopItem = {
    name: "connection/shop",
    meta: { eve: { requires: ">=1.9.0" } },
  };
  const linearItem = {
    name: "connection/linear",
    meta: { eve: { requires: ">=0.29.0" } },
  };
  try {
    await mkdir(join(outputDir, "connection"), { recursive: true });
    await Promise.all([
      writeFile(
        join(outputDir, "registry.json"),
        JSON.stringify({ items: [shopItem, linearItem] }),
      ),
      writeFile(join(outputDir, "connection", "shop.json"), JSON.stringify(shopItem)),
      writeFile(join(outputDir, "connection", "linear.json"), JSON.stringify(linearItem)),
      writeFile(requirementsPath, JSON.stringify({ items: ["connection/shop"] })),
      writeFile(packagePath, JSON.stringify({ version: "1.20.0" })),
    ]);

    await applyStagedRegistryOutputRequirements({
      outputDir,
      packagePath,
      requirementsPath,
    });

    const builtIndex = JSON.parse(await readFile(join(outputDir, "registry.json"), "utf8"));
    const builtShop = JSON.parse(
      await readFile(join(outputDir, "connection", "shop.json"), "utf8"),
    );
    const builtLinear = JSON.parse(
      await readFile(join(outputDir, "connection", "linear.json"), "utf8"),
    );
    assert.equal(builtIndex.items[0].meta.eve.requires, ">1.20.0");
    assert.equal(builtIndex.items[1].meta.eve.requires, ">=0.29.0");
    assert.equal(builtShop.meta.eve.requires, ">1.20.0");
    assert.equal(builtLinear.meta.eve.requires, ">=0.29.0");
    assert.deepEqual(JSON.parse(await readFile(requirementsPath, "utf8")), {
      items: ["connection/shop"],
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("leaves built public registry outputs untouched when no staged requirements exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-registry-output-"));
  const outputDir = join(root, "public", "r");
  const requirementsPath = join(root, "missing.json");
  const packagePath = join(root, "package.json");
  const shopItem = {
    name: "connection/shop",
    meta: { eve: { requires: ">=1.21.0" } },
  };
  try {
    await mkdir(join(outputDir, "connection"), { recursive: true });
    await Promise.all([
      writeFile(join(outputDir, "registry.json"), JSON.stringify({ items: [shopItem] })),
      writeFile(join(outputDir, "connection", "shop.json"), JSON.stringify(shopItem)),
      writeFile(packagePath, JSON.stringify({ version: "1.21.0" })),
    ]);

    await applyStagedRegistryOutputRequirements({
      outputDir,
      packagePath,
      requirementsPath,
    });

    assert.equal(
      JSON.parse(await readFile(join(outputDir, "connection", "shop.json"), "utf8")).meta.eve
        .requires,
      ">=1.21.0",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
