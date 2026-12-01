#!/usr/bin/env node
// Derives eve's sandbox image tags from the Dockerfiles, so a tag names exactly
// one image definition; eve pins both tags in source and the release workflow
// publishes each once. Only the Dockerfiles are hashed: release.yml build
// settings and the floating `# syntax=` frontend are not, so changing them
// also needs a Dockerfile edit to publish a new image. The eve-git tag hashes
// the default tag plus packages/eve/Dockerfile.git, which layers `gh` on it.
//
//   node scripts/sandbox-image-tag.mjs           print the tag
//   node scripts/sandbox-image-tag.mjs --git     print the eve-git tag
//   node scripts/sandbox-image-tag.mjs --check   fail when a pinned tag is stale
//   node scripts/sandbox-image-tag.mjs --write   update the pinned tags

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const pinnedTagPath = join(repoRoot, "packages/eve/src/execution/sandbox/bindings/eve-image.ts");

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const hash = (contents) => createHash("sha256").update(contents).digest("hex").slice(0, 12);

// Reading build-context files (COPY, ADD, or a RUN --mount) would let an image change
// without changing its tag.
function readDockerfile(label) {
  const contents = readFileSync(join(repoRoot, label), "utf8").replaceAll("\r\n", "\n");
  if (/^\s*(COPY|ADD)\s|--mount=/im.test(contents)) {
    fail(
      `${label} reads build-context files (COPY, ADD, or RUN --mount). Include those files in the hash in scripts/sandbox-image-tag.mjs.`,
    );
  }
  return contents;
}

const tag = `dockerfile-${hash(readDockerfile("packages/eve/Dockerfile"))}`;
const gitTag = `git-${hash(`${tag}\n${readDockerfile("packages/eve/Dockerfile.git")}`)}`;
const mode = process.argv[2];

if (mode === undefined) {
  console.log(tag);
} else if (mode === "--git") {
  console.log(gitTag);
} else if (mode === "--check" || mode === "--write") {
  const pins = [
    { constant: "EVE_SANDBOX_IMAGE_TAG", dockerfile: "packages/eve/Dockerfile", tag },
    {
      constant: "EVE_GIT_SANDBOX_IMAGE_TAG",
      dockerfile: "packages/eve/Dockerfile.git",
      tag: gitTag,
    },
  ];
  let source = readFileSync(pinnedTagPath, "utf8");
  let stale = false;
  for (const pin of pins) {
    const pattern = new RegExp(`const ${pin.constant} = "([^"]*)";`);
    const pinned = source.match(pattern)?.[1];
    if (pinned === undefined) fail(`Could not find ${pin.constant} in ${pinnedTagPath}.`);
    if (pinned === pin.tag) {
      console.log(`${pin.constant} is up to date: ${pin.tag}`);
    } else if (mode === "--write") {
      source = source.replace(pattern, `const ${pin.constant} = "${pin.tag}";`);
      console.log(`Updated ${pin.constant}: ${pinned} -> ${pin.tag}`);
    } else {
      stale = true;
      console.error(
        `${pin.constant} ${pinned} does not match ${pin.dockerfile} (${pin.tag}). Run \`pnpm sandbox-image:tag --write\`.`,
      );
    }
  }
  if (stale) process.exit(1);
  if (mode === "--write") writeFileSync(pinnedTagPath, source);
} else {
  fail(`Unknown argument: ${mode}. Expected --git, --check, or --write.`);
}
