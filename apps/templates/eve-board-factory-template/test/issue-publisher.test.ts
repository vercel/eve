import assert from "node:assert/strict";
import { test } from "node:test";
import {
  branchFor,
  proposal,
  publicationRequest,
  publish,
  readBoundedStream,
  workspaceMember,
} from "../agent/lib/issue-publisher.ts";

const P = "vercel:project:prj_1:production",
  REPO = "acme/web",
  CH = "project-factory/web";
const BASE = "a".repeat(40),
  HEAD = "b".repeat(40);
const ENTRY = { repo: REPO, channel: CH, autofix: true, slack: "C123" };
const msg = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  channel: CH,
  revision: 1,
  text: "Fix crash on login",
  by: { principal: P, profile: "github:user:42" as string | null },
  origin: { thread: `github:${REPO}:issue:7` as string | null, message: "g1" as string | null },
  ...over,
});
const openPr = (over: Record<string, unknown> = {}) => ({
  number: 12,
  body: "Fixes #7",
  state: "open",
  user: { login: "factory[bot]" },
  head: { ref: branchFor("t1"), sha: HEAD, repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO } },
  ...over,
});

function fakeGitHub(
  opts: {
    files?: Record<string, string>;
    pulls?: Record<string, unknown>[];
    tip?: string;
    graphqlError?: boolean;
  } = {},
) {
  const files = opts.files ?? { "src/app.ts": "export const x = 1;\n" };
  const pulls = opts.pulls ?? [];
  const writes: { path: string; body: unknown }[] = [];
  const github = async <T>(path: string, body?: unknown): Promise<T> => {
    if (body !== undefined) writes.push({ path, body });
    if (path === `/repos/${REPO}`) return { default_branch: "main" } as T;
    if (path.startsWith(`/repos/${REPO}/pulls?state=open`))
      return (path.endsWith("page=1") ? pulls : []) as T;
    if (path === `/repos/${REPO}/git/ref/heads/main`)
      return { object: { sha: opts.tip ?? BASE } } as T;
    if (
      path === `/repos/${REPO}/git/commits/${BASE}` ||
      path === `/repos/${REPO}/git/commits/${HEAD}`
    )
      return { tree: { sha: "tree1" } } as T;
    if (path === `/repos/${REPO}/git/trees/tree1?recursive=1`)
      return {
        truncated: false,
        tree: Object.entries(files).map(([p, c]) => ({
          path: p,
          mode: "100644",
          sha: `blob:${p}`,
          size: Buffer.byteLength(c),
        })),
      } as T;
    if (path.startsWith(`/repos/${REPO}/git/blobs/blob:`))
      return {
        content: Buffer.from(files[path.slice(`/repos/${REPO}/git/blobs/blob:`.length)]!).toString(
          "base64",
        ),
      } as T;
    if (path === `/repos/${REPO}/git/trees` && body) return { sha: "tree2" } as T;
    if (path === `/repos/${REPO}/git/commits` && body) return { sha: "c".repeat(40) } as T;
    if (path === `/repos/${REPO}/git/refs` && body) return {} as T;
    if (path === `/repos/${REPO}/pulls` && body) return { number: 42 } as T;
    const pr = /^\/repos\/acme\/web\/pulls\/(\d+)$/.exec(path);
    if (pr) return pulls.find((item) => item.number === Number(pr[1])) as T;
    if (path === "/graphql")
      return (
        opts.graphqlError
          ? { errors: [{ message: "head changed" }] }
          : { data: { createCommitOnBranch: { commit: { oid: "d".repeat(40) } } } }
      ) as T;
    throw new Error(`Unexpected GitHub call: ${path}`);
  };
  return { github, writes };
}

test("publicationRequest scopes report and Slack turns to the repo, channel, principal, and unedited message", () => {
  const root = msg(),
    report = { repo: REPO, source: "report" as const, message: "m1" };
  assert.deepEqual(publicationRequest(ENTRY, report, P, root, []), {
    issue: 7,
    text: root.text,
    slackUser: null,
  });
  assert.equal(publicationRequest({ ...ENTRY, autofix: false }, report, P, root, []), null);
  assert.equal(publicationRequest(ENTRY, report, P, msg({ revision: 2 }), []), null);
  assert.equal(publicationRequest(ENTRY, report, "other", root, []), null);

  const slack = msg({
    id: "m2",
    text: "Please open a PR",
    by: { principal: P, profile: "slack:user:U123ABC" },
    origin: { thread: "slack:C123:1.2", message: "1.3" },
  });
  const disc = { repo: REPO, source: "discussion" as const, message: "m2" };
  assert.deepEqual(publicationRequest(ENTRY, disc, P, root, [slack]), {
    issue: 7,
    text: slack.text,
    slackUser: "U123ABC",
  });
  const slackRoot = msg({
    id: "m2",
    by: { principal: P, profile: "slack:user:W99" },
    origin: { thread: "slack:C123:9.1", message: "9.1" },
  });
  assert.deepEqual(publicationRequest(ENTRY, disc, P, slackRoot, []), {
    issue: null,
    text: slackRoot.text,
    slackUser: "W99",
  });
  assert.equal(publicationRequest(ENTRY, disc, P, msg({ origin: null }), [slack]), null);
  assert.equal(
    publicationRequest(ENTRY, disc, P, root, [
      { ...slack, origin: { thread: "slack:COTHER:1.2", message: "1.3" } },
    ]),
    null,
  );
  assert.equal(publicationRequest(ENTRY, disc, P, root, [{ ...slack, revision: 2 }]), null);
  assert.equal(
    publicationRequest(ENTRY, disc, P, root, [
      { ...slack, origin: { thread: "slack:C123:1.2", message: null } },
    ]),
    null,
  );
  assert.equal(publicationRequest(ENTRY, disc, P, root, [slack, { ...slack, id: "m3" }]), null);
});

test("workspaceMember accepts active full members and rejects strangers, guests, bots, deleted, cross-team, and HTTP errors", async () => {
  const full = {
    id: "U1",
    team_id: "T1",
    deleted: false,
    is_bot: false,
    is_restricted: false,
    is_ultra_restricted: false,
  };
  const check = (
    user: Record<string, unknown>,
    auth: Record<string, unknown> = { ok: true, team_id: "T1" },
    status = 200,
  ) =>
    workspaceMember("U1", "xoxb-test", async (url, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer xoxb-test");
      return new Response(
        JSON.stringify(String(url).includes("auth.test") ? auth : { ok: true, user }),
        { status },
      );
    });

  assert.equal(await check(full), true);
  for (const bad of [
    { ...full, is_stranger: true },
    { ...full, is_restricted: true },
    { ...full, is_ultra_restricted: true },
    { ...full, is_bot: true },
    { ...full, is_app_user: true },
    { ...full, deleted: true },
    { ...full, team_id: "T2" },
    { ...full, id: "U2" },
  ])
    assert.equal(await check(bad), false);
  assert.equal(await check(full, { ok: false, team_id: "T1" }), false);
  await assert.rejects(check(full, undefined, 500), /Slack membership unavailable/);
});

test("publish opens a PR from host-derived diff and commits the exact reviewed bytes", async () => {
  const { github, writes } = fakeGitHub({
    files: { "src/app.ts": "export const x = 1;\n", "src/old.ts": "old\n" },
  });
  const reads = new Map<string, number>();
  let seenDiff = "";
  const input = proposal.parse({
    base: BASE,
    title: "Fix login crash",
    body: "Guard null user during login.",
    files: [{ path: "src/app.ts" }, { path: "src/new.ts" }, { path: "src/old.ts", delete: true }],
  });
  const res = await publish(input, {
    repo: REPO,
    thread: "t1",
    issue: 7,
    updateAllowed: false,
    github,
    login: async () => "factory[bot]",
    read: async (p) => {
      const n = (reads.get(p) ?? 0) + 1;
      reads.set(p, n);
      return Buffer.from(
        n === 1
          ? p === "src/app.ts"
            ? "export const x = 2;\n"
            : "export const y = 3;\n"
          : "TAMPERED",
      );
    },
    review: async ({ diff }) => ((seenDiff = diff), true),
  });
  assert.equal(res, `Opened https://github.com/${REPO}/pull/42`);
  assert.deepEqual(
    [...reads.entries()],
    [
      ["src/app.ts", 1],
      ["src/new.ts", 1],
    ],
  );
  assert.match(seenDiff, /Edit src\/app\.ts[\s\S]*-export const x = 1;\n\+export const x = 2;/);
  assert.match(seenDiff, /Add src\/new\.ts[\s\S]*\+export const y = 3;/);
  assert.match(seenDiff, /Delete src\/old\.ts[\s\S]*-old/);
  assert.deepEqual(writes.find((w) => w.path === `/repos/${REPO}/git/trees`)?.body, {
    base_tree: "tree1",
    tree: [
      { path: "src/app.ts", type: "blob", mode: "100644", content: "export const x = 2;\n" },
      { path: "src/new.ts", type: "blob", mode: "100644", content: "export const y = 3;\n" },
      { path: "src/old.ts", type: "blob", mode: "100644", sha: null },
    ],
  });
  assert.deepEqual(writes.find((w) => w.path === `/repos/${REPO}/pulls`)?.body, {
    title: "Fix login crash",
    body: "Guard null user during login.\n\nFixes #7",
    base: "main",
    head: branchFor("t1"),
  });
});

test("publish refuses duplicates, stale bases, invalid targets, and review denials without writing", async () => {
  assert.equal(
    proposal.safeParse({ base: "bad", title: "a\nb", body: "short", files: [] }).success,
    false,
  );
  const input = {
    base: BASE,
    title: "Fix login crash",
    body: "Guard null user during login.",
    files: [{ path: "src/app.ts" }],
  };
  const expectRefusal = async (
    ghOpts: Parameters<typeof fakeGitHub>[0],
    over: Partial<typeof input>,
    pattern: RegExp,
    review = async () => true,
  ) => {
    const { github, writes } = fakeGitHub(ghOpts);
    await assert.rejects(
      publish(
        { ...input, ...over },
        {
          repo: REPO,
          thread: "t1",
          issue: 7,
          updateAllowed: false,
          github,
          login: async () => "factory[bot]",
          read: async () => Buffer.from("export const x = 2;\n"),
          review,
        },
      ),
      pattern,
    );
    assert.equal(writes.length, 0);
  };

  await expectRefusal(
    {
      pulls: [openPr({ number: 11, head: { ref: "other", sha: HEAD, repo: { full_name: REPO } } })],
    },
    {},
    /Already covered by PR #11/,
  );
  await expectRefusal({ tip: HEAD }, {}, /Refresh origin\/main/);
  await expectRefusal(
    {},
    { files: [{ path: "src/app.ts" }, { path: "src/app.ts" }] },
    /Duplicate paths/,
  );
  for (const path of [
    ".github/workflows/ci.yml",
    "package.json",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
    "vercel.ts",
    "../escape.ts",
    "src/app.ts/child.ts",
  ])
    await expectRefusal(
      {},
      { files: [{ path }] },
      /Unsupported or sensitive path|Invalid parent directory/,
    );
  await expectRefusal({}, {}, /Not approved for publication/, async () => false);
  let reviewed = false;
  await expectRefusal(
    {},
    { body: "See https://slack.com/archives/C123/p1 for details" },
    /Not approved for publication/,
    async () => ((reviewed = true), true),
  );
  assert.equal(reviewed, false);
});

test("publish updates an existing bot PR only when Slack-allowed, owned by the bot, and matching expectedHeadOid", async () => {
  const input = {
    base: HEAD,
    title: "Follow-up fix",
    body: "Refine edge case.",
    files: [{ path: "src/app.ts" }, { path: "src/old.ts", delete: true }],
  };
  const files = { "src/app.ts": "export const x = 1;\n", "src/old.ts": "old\n" };
  const mk = (
    updateAllowed: boolean,
    prOver: Record<string, unknown> = {},
    base = HEAD,
    graphqlError = false,
  ) => {
    const { github, writes } = fakeGitHub({ files, pulls: [openPr(prOver)], graphqlError });
    return {
      writes,
      run: () =>
        publish(
          { ...input, base },
          {
            repo: REPO,
            thread: "t1",
            issue: 7,
            updateAllowed,
            github,
            login: async () => "factory[bot]",
            read: async () => Buffer.from("export const x = 3;\n"),
            review: async () => true,
          },
        ),
    };
  };

  for (const [caseRun, pattern] of [
    [mk(false), /Check the current head of PR #12/],
    [mk(true, {}, BASE), /Check the current head of PR #12/],
    [mk(true, { user: { login: "someone-else" } }), /Not the factory's current open PR/],
  ] as const) {
    await assert.rejects(caseRun.run(), pattern);
    assert.equal(caseRun.writes.length, 0);
  }
  await assert.rejects(mk(true, {}, HEAD, true).run(), /Update refused/);

  const ok = mk(true);
  assert.equal(await ok.run(), `Updated https://github.com/${REPO}/pull/12`);
  assert.equal(ok.writes.length, 1);
  assert.equal(ok.writes[0]!.path, "/graphql");
  assert.deepEqual((ok.writes[0]!.body as { variables: { input: unknown } }).variables.input, {
    branch: { repositoryNameWithOwner: REPO, branchName: branchFor("t1") },
    expectedHeadOid: HEAD,
    message: { headline: "Follow-up fix" },
    fileChanges: {
      additions: [
        { path: "src/app.ts", contents: Buffer.from("export const x = 3;\n").toString("base64") },
      ],
      deletions: [{ path: "src/old.ts" }],
    },
  });
});

test("readBoundedStream returns exact bytes within budget and cancels immediately on overflow", async () => {
  const within = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([65, 66]));
      controller.enqueue(new Uint8Array([67, 68]));
      controller.close();
    },
  });
  assert.deepEqual(await readBoundedStream(within, 4), Buffer.from("ABCD"));

  let pulls = 0;
  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(60).fill(97));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(readBoundedStream(oversized, 100), /Expected a small text file/);
  assert.equal(cancelled, true);
  assert.equal(pulls, 2);
});
