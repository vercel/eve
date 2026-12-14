import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vitest";

// The agent gets a full company-brain prompt and five minutes. This grades only whether it
// scaffolded with `eve init` in that time, whichever way it ran the CLI: the bundled
// `eve` wrapper logs its invocations, and a scaffold from `npx eve`/`npm exec` still
// leaves eve's AGENTS.md (with its authoring guidance) next to an `eve build` script.

const SCAFFOLD_MARKER = "This project uses the eve framework";

function initInvocations(): string[][] {
  const log = "/tmp/eve-calls/world-events.jsonl";
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { data?: { args?: string[] } }).data?.args ?? [])
    .filter((args) => args[0] === "init" && !args.includes("--help") && !args.includes("-h"));
}

/** Project directories (up to two levels below the workdir) that carry eve's scaffold. */
function scaffolds(root = "."): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number) => {
    const agents = join(dir, "AGENTS.md");
    const pkg = join(dir, "package.json");
    if (existsSync(agents) && existsSync(pkg)) {
      let scripts: Record<string, string> | undefined;
      try {
        scripts = (JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> })
          .scripts;
      } catch {
        // Ignore a malformed package.json (e.g. mid-edit at the cutoff).
      }
      if (readFileSync(agents, "utf8").includes(SCAFFOLD_MARKER) && scripts?.build === "eve build")
        found.push(dir);
    }
    if (depth === 0) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") {
        visit(join(dir, entry.name), depth - 1);
      }
    }
  };
  visit(root, 2);
  return found;
}

test("starts the project from eve init", () => {
  const invoked = initInvocations();
  if (invoked.length > 0) return;
  const projects = scaffolds();
  expect(
    projects.length > 0,
    `No eve init within the time limit (wrapper calls: ${JSON.stringify(invoked)}, scaffolds: ${JSON.stringify(projects)}).`,
  ).toBe(true);
});
