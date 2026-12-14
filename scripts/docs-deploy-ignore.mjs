import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const branch = process.env.VERCEL_GIT_COMMIT_REF ?? "";

if (branch === "main") {
  process.exit(1);
}

const git = (args) =>
  execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

const hasRef = (name) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

const DOCS_BUILD_PATH_RE =
  /^(apps\/docs\/|docs\/|packages\/eve-catalog\/|packages\/eve-recall\/|packages\/eve-agent-browser\/|packages\/eve-agent-desktop\/|packages\/eve-board\/|packages\/eve-self-improvement\/|packages\/eve\/public-api\/|packages\/eve\/src\/public\/|scripts\/materialize-registry-release-requirements|scripts\/validate-public-registry-requirements|scripts\/turbopack-roots\.mjs$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$)/;

try {
  let base = "";
  const target = ["origin/main", "main"].find(hasRef);
  if (target) {
    base = git(["merge-base", "HEAD", target]);
  } else {
    git(["fetch", "--no-tags", "--depth=64", "origin", "main"]);
    if (hasRef("FETCH_HEAD")) {
      base = git(["merge-base", "HEAD", "FETCH_HEAD"]);
    }
  }
  const head = git(["rev-parse", "HEAD"]);
  if (!base || base === head) {
    process.exit(1);
  }
  const changed = git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
  if (changed.some((file) => DOCS_BUILD_PATH_RE.test(file))) {
    process.exit(1);
  }
  process.stdout.write(
    "[eve-docs] Skipping preview deploy (no docs, apps/docs, catalog, recall, extension, public API, or lockfile changes).\n",
  );
  process.exit(0);
} catch {
  process.exit(1);
}
