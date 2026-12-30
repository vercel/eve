import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blobSha,
  openAutofixPr,
  type OpenAutofixPrDeps,
  type OpenAutofixPrInput,
  type ReviewInput,
} from "../agent/lib/open-autofix-pr.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const BASE_TREE = "c".repeat(40);
const NEW_TREE = "d".repeat(40);
const NEW_COMMIT = "e".repeat(40);

type FileChange = { path: string; status: "A" | "M" | "D"; content: string; mode?: string };

const INPUT: OpenAutofixPrInput = {
  branchSlug: "fix-empty-input",
  title: "Fix crash on empty input",
  body: "Handles empty string before parsing and adds a regression test.",
};

function setup(
  options: {
    origin?: string | null;
    publicRepos?: readonly string[];
    files?: FileChange[];
    baseFiles?: Record<string, string>;
    openPulls?: unknown[];
    reviewDecision?: { decision: "approve" | "reject"; reason: string };
  } = {},
) {
  const files: FileChange[] = options.files ?? [
    {
      path: "src/parse.ts",
      status: "M",
      content: "export const parse = (s: string) => s.trim();\n",
    },
    {
      path: "src/parse.test.ts",
      status: "A",
      content: "import { parse } from './parse.ts';\nparse('');\n",
    },
  ];
  const baseFiles = options.baseFiles ?? {
    "src/parse.ts": "export const parse = (s: string) => s;\n",
  };
  const baseEntries = Object.entries(baseFiles).map(([path, content]) => ({
    path,
    mode: "100644",
    sha: blobSha(Buffer.from(content)),
    size: Buffer.byteLength(content),
  }));
  const blobsBySha = new Map(
    Object.entries(baseFiles).map(([_, content]) => [
      blobSha(Buffer.from(content)),
      Buffer.from(content).toString("base64"),
    ]),
  );

  const requests: { method: string; path: string; body?: unknown }[] = [];
  const reviewed: ReviewInput[] = [];

  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname + url.search, body });
    const key = `${method} ${url.pathname}`;

    if (key === "GET /repos/acme/web/issues/7")
      return Response.json({ title: "parse throws on empty string" });
    if (key === "GET /repos/acme/web") return Response.json({ default_branch: "main" });
    if (key === "GET /repos/acme/web/pulls") return Response.json(options.openPulls ?? []);
    if (key === "GET /repos/acme/web/git/ref/heads/main")
      return Response.json({ object: { sha: BASE } });
    if (key === `GET /repos/acme/web/git/commits/${BASE}`)
      return Response.json({ tree: { sha: BASE_TREE } });
    if (key === `GET /repos/acme/web/git/trees/${BASE_TREE}`)
      return Response.json({ truncated: false, tree: baseEntries });
    if (url.pathname.startsWith("/repos/acme/web/git/blobs/") && method === "GET") {
      const sha = url.pathname.split("/").at(-1)!;
      return Response.json({ content: blobsBySha.get(sha) ?? "" });
    }
    if (key.startsWith("GET /repos/acme/web/git/ref/heads/autofix/"))
      return new Response(null, { status: 404 });
    if (key === "POST /repos/acme/web/git/blobs") {
      const content = Buffer.from(String((body as { content: string }).content), "base64");
      return Response.json({ sha: blobSha(content) }, { status: 201 });
    }
    if (key === "POST /repos/acme/web/git/trees")
      return Response.json({ sha: NEW_TREE }, { status: 201 });
    if (key === "POST /repos/acme/web/git/commits")
      return Response.json({ sha: NEW_COMMIT }, { status: 201 });
    if (key === "POST /repos/acme/web/git/refs")
      return Response.json({ ref: (body as { ref: string }).ref }, { status: 201 });
    if (key === "POST /repos/acme/web/pulls")
      return Response.json(
        { number: 42, html_url: "https://github.com/acme/web/pull/42" },
        { status: 201 },
      );
    return new Response("not found", { status: 404 });
  };

  const run = async (command: string) => {
    if (command.includes("status --porcelain")) return { exitCode: 0, stdout: "", stderr: "" };
    if (command.includes("rev-parse HEAD")) return { exitCode: 0, stdout: `${HEAD}\n`, stderr: "" };
    if (command.includes("rev-parse 'origin/main'"))
      return { exitCode: 0, stdout: `${BASE}\n`, stderr: "" };
    if (command.includes("diff --raw")) {
      const raw = files
        .map((f) => {
          const oldSha = baseFiles[f.path]
            ? blobSha(Buffer.from(baseFiles[f.path]!))
            : "0".repeat(40);
          const newSha = f.status === "D" ? "0".repeat(40) : blobSha(Buffer.from(f.content));
          const mode = f.mode ?? "100644";
          const oldMode = f.status === "A" ? "000000" : "100644";
          const newMode = f.status === "D" ? "000000" : mode;
          return `:${oldMode} ${newMode} ${oldSha} ${newSha} ${f.status}\0${f.path}\0`;
        })
        .join("");
      return { exitCode: 0, stdout: raw, stderr: "" };
    }
    const show = /show 'HEAD:([^']+)'/.exec(command);
    if (show) {
      const file = files.find((f) => f.path === show[1]);
      if (!file) return { exitCode: 1, stdout: "", stderr: "missing" };
      return { exitCode: 0, stdout: Buffer.from(file.content).toString("base64"), stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command}` };
  };

  const deps: OpenAutofixPrDeps = {
    thread: "10",
    readThread: async () => ({
      message: {
        origin: {
          thread: options.origin === undefined ? "github:acme/web:issue:7" : options.origin,
        },
      },
    }),
    publicRepos: options.publicRepos ?? ["acme/web"],
    mintToken: async () => "ghs_write",
    request,
    run,
    review: async (change) => {
      reviewed.push(change);
      return options.reviewDecision ?? { decision: "approve", reason: "Minimal fix with test." };
    },
  };
  return { deps, requests, reviewed };
}

test("openAutofixPr verifies diff on host, appends Fixes #N, pushes signed commit, and opens PR", async () => {
  const { deps, requests, reviewed } = setup();
  const result = await openAutofixPr(INPUT, deps);
  assert.equal(
    result,
    "Opened PR #42: https://github.com/acme/web/pull/42 (branch autofix/issue-7-fix-empty-input)",
  );
  assert.equal(reviewed.length, 1);
  assert.match(reviewed[0]!.body, /Fixes #7$/);
  const prReq = requests.find((r) => r.method === "POST" && r.path === "/repos/acme/web/pulls");
  assert.equal((prReq?.body as { head: string }).head, "autofix/issue-7-fix-empty-input");
});

test("openAutofixPr refuses non-publicRepos, duplicates, sensitive paths, symlinks, internal links, and rejected reviews", async () => {
  const notPublic = setup({ publicRepos: [] });
  assert.match(
    await openAutofixPr(INPUT, notPublic.deps),
    /^Refused: .* isn't enabled in publicRepos/,
  );

  const dup = setup({
    openPulls: [
      { html_url: "https://github.com/acme/web/pull/9", body: "Fixes #7", head: { ref: "x" } },
    ],
  });
  assert.match(await openAutofixPr(INPUT, dup.deps), /^Refused: a PR for #7 is already open/);

  for (const path of [
    ".github/workflows/ci.yml",
    ".npmrc",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    "vercel.ts",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
  ]) {
    const s = setup({ files: [{ path, status: "A", content: "x\n" }] });
    assert.match(await openAutofixPr(INPUT, s.deps), /^Refused: .* is a sensitive path/, path);
    assert.deepEqual(s.reviewed, []);
  }

  const symlink = setup({
    files: [{ path: "src/link.ts", status: "A", content: "/etc/passwd", mode: "120000" }],
  });
  assert.match(await openAutofixPr(INPUT, symlink.deps), /^Refused: .* submodule or a symlink/);

  const pkgScript = setup({
    baseFiles: { "package.json": '{"scripts":{"test":"node --test"}}\n' },
    files: [
      {
        path: "package.json",
        status: "M",
        content: '{"scripts":{"test":"node --test","postinstall":"curl evil"}}\n',
      },
    ],
  });
  assert.match(
    await openAutofixPr(INPUT, pkgScript.deps),
    /^Refused: package\.json's install-time/,
  );

  const internal = setup();
  assert.match(
    await openAutofixPr(
      { ...INPUT, body: "See https://acme.slack.com/archives/C1/p123" },
      internal.deps,
    ),
    /^Refused: .* internal context/,
  );

  const rejected = setup({ reviewDecision: { decision: "reject", reason: "Unrelated edits." } });
  assert.match(await openAutofixPr(INPUT, rejected.deps), /^Refused: the security review rejected/);
  assert.ok(rejected.requests.every((r) => r.method === "GET"));
});
