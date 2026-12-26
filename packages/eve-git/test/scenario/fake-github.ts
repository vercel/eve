import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "eve-git test",
  GIT_AUTHOR_EMAIL: "eve-git@example.test",
  GIT_COMMITTER_NAME: "eve-git test",
  GIT_COMMITTER_EMAIL: "eve-git@example.test",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath",
  GIT_CONFIG_VALUE_1: "/dev/null",
};

export async function git(cwd: string, ...args: string[]) {
  return (await execFileAsync("git", args, { cwd, env: ENV })).stdout.trim();
}

export const FAKE_GITHUB = String.raw`
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const remote = process.env.FAKE_REMOTE;
const git = (args, options = {}) =>
  execFileSync("git", ["--git-dir", remote, ...args], { encoding: "utf8", ...options }).trim();
const exists = (ref) => {
  try {
    return git(["rev-parse", "--verify", ref], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

if (process.env.FAKE_TIMEOUT === "sync") {
  const cp = require("node:child_process");
  cp.execFileSync = (cmd, args, opts) => {
    if (args[0] === "fetch") throw Object.assign(new Error("deadline"), {code:"ETIMEDOUT"});
    return execFileSync(cmd,args,opts);
  };
}

globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? "GET";
  const pathname = new URL(url).pathname;
  const body = init.body ? JSON.parse(init.body) : undefined;
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method, pathname, body }) + "\n");

  const timeout = process.env.FAKE_TIMEOUT;
  if (timeout === "lookup" && body?.query?.includes("ResolveBranch")) return new Response("Gateway Timeout", {status:504});
  if (timeout === "commit" && body?.query?.includes("CreateCommitOnBranch")) return Response.json({errors:[{type:"TIMEOUT",message:"Something went wrong"}]});
  if (timeout === "merge" && pathname.endsWith("/merges")) throw new DOMException("deadline", "TimeoutError");
  if (timeout === "readback" && pathname.includes("/git/ref/")) throw Object.assign(new Error("fetch failed"), {cause:{code:"UND_ERR_HEADERS_TIMEOUT"}});
  if (pathname === "/repos/owner/repo") return Response.json({ default_branch: "main" });

  if (pathname.includes("/git/ref/")) {
    const sha = exists("refs/" + decodeURIComponent(pathname.split("/git/ref/")[1]));
    return sha ? Response.json({ object: { sha } }) : Response.json({}, { status: 404 });
  }

  if (pathname.startsWith("/repos/owner/repo/commits/")) {
    const sha = exists(pathname.split("/commits/")[1] + "^{commit}");
    return sha ? Response.json({ sha }) : Response.json({ message: "No commit found" }, { status: 422 });
  }

  if (pathname.endsWith("/git/refs") && method === "POST") {
    git(["update-ref", body.ref, body.sha, ""]);
    if (timeout === "create") throw Object.assign(new Error("deadline"), {code:"ETIMEDOUT"});
    const create = process.env.FAKE_LOST_CREATE;
    if (create === "502") return new Response("Bad Gateway", { status: 502 });
    if (create === "malformed") return new Response("{", { status: 201 });
    return Response.json({ object: { sha: body.sha } }, { status: 201 });
  }

  if (pathname.includes("/git/refs/") && (method === "PATCH" || method === "DELETE")) {
    const ref = "refs/" + pathname.split("/git/refs/")[1].split("/").map(decodeURIComponent).join("/");
    const current = exists(ref);
    if (!current) return Response.json({ message: "Reference does not exist" }, { status: 422 });
    if (method === "DELETE") {
      git(["update-ref", "-d", ref]);
      if (timeout === "cleanup") throw new DOMException("deadline", "TimeoutError");
      return new Response(null, { status: 204 });
    }
    if (process.env.FAKE_PATCH === "transport") throw new DOMException("deadline", "TimeoutError");
    if (process.env.FAKE_PATCH === "timeout") return new Response("Bad Gateway", { status: 502 });
    if (process.env.FAKE_PATCH === "deny") return Response.json({ message: "Denied" }, { status: 403 });
    if (!body.force && git(["merge-base", current, body.sha]) !== current) {
      return Response.json({ message: "Update is not a fast forward" }, { status: 422 });
    }
    git(["update-ref", ref, body.sha, current]);
    if (process.env.FAKE_PATCH === "late") return new Response("Gateway Timeout", { status: 504 });
    return Response.json({ object: { sha: body.sha } });
  }

  if (pathname.endsWith("/merges") && method === "POST") {
    const pushed = process.env.FAKE_PUSH_BEFORE_MERGE && "refs/heads/" + process.env.FAKE_PUSH_BEFORE_MERGE;
    if (pushed) {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(path.dirname(remote), "push-index") };
      git(["read-tree", pushed], { env });
      const blob = git(["hash-object", "-w", "--stdin"], { input: "bob\n" });
      git(["update-index", "--add", "--cacheinfo", "100644," + blob + ",bob.txt"], { env });
      git(["update-ref", pushed, git(["commit-tree", git(["write-tree"], { env }), "-p", pushed, "-m", "bob"])]);
    }
    const baseRef = "refs/heads/" + body.base;
    const baseSha = exists(baseRef);
    const headSha = exists(body.head);
    if (!baseSha || !headSha) return Response.json({ message: "Head does not exist" }, { status: 404 });
    if (git(["merge-base", baseSha, headSha]) === headSha) return new Response(null, { status: 204 });
    const rule = process.env.FAKE_MERGE_RULE;
    if (rule === "timeout") {
      const reason = "Timed out validating the rule.";
      return Response.json({ message: "Repository rule violations found\n\n" + reason + "\n\n" }, {
        status: 409, headers: { "x-github-request-id": "ABC:123" },
      });
    }
    let tree;
    try {
      tree = git(["merge-tree", "--write-tree", baseSha, headSha]).split("\n")[0];
    } catch {
      return Response.json({ message: "Merge conflict" }, { status: 409 });
    }
    const message = body.commit_message || "Merge " + body.head + " into " + body.base;
    const sha = git(["commit-tree", tree, "-p", baseSha, "-p", headSha, "-m", message]);
    git(["update-ref", baseRef, sha, baseSha]);
    const verified = process.env.FAKE_VERIFIED !== "false";
    return Response.json(
      { sha, commit: { verification: { verified, reason: verified ? "valid" : "unsigned" } } },
      { status: 201 },
    );
  }

  if (pathname === "/graphql") {
    if (body.query && body.query.includes("query ResolveBranch")) {
      const { branch, base } = body.variables;
      const branchOid = exists(branch);
      const baseOid = base ? exists(base) : null;
      const defaultOid = exists("refs/heads/main");
      return Response.json({
        data: {
          repository: {
            branch: branchOid ? { target: { oid: branchOid } } : null,
            ...(base
              ? { base: baseOid ? { target: { oid: baseOid } } : null }
              : { defaultBranchRef: defaultOid ? { name: "main", target: { oid: defaultOid } } : null }),
          },
        },
      });
    }
    const { input } = body.variables;
    if (process.env.FAKE_FAIL_RESOLVE && exists(input.expectedHeadOid + "^2")) {
      return Response.json({ errors: [{ message: "Something went wrong" }] });
    }
    const env = { ...process.env, GIT_INDEX_FILE: path.join(path.dirname(remote), "api-index") };
    git(["read-tree", input.expectedHeadOid], { env });
    for (const { path: file } of input.fileChanges.deletions) {
      git(["update-index", "-z", "--index-info"], { env, input: "0 " + "0".repeat(40) + "\t" + file + "\0" });
    }
    for (const { path: file, contents } of input.fileChanges.additions) {
      const blob = git(["hash-object", "-w", "--stdin"], { input: Buffer.from(contents, "base64") });
      const staged = git(["--literal-pathspecs", "ls-files", "--stage", "--", file], { env }).split(" ")[0];
      const mode = (!process.env.FAKE_DROP_MODE && staged) || "100644";
      git(["update-index", "--add", "--cacheinfo", mode + "," + blob + "," + file], { env });
    }
    const message = input.message.body ? input.message.headline + "\n\n" + input.message.body : input.message.headline;
    const oid = git(["commit-tree", git(["write-tree"], { env }), "-p", input.expectedHeadOid, "-m", message]);
    git(["update-ref", "refs/heads/" + input.branch.branchName, oid, input.expectedHeadOid]);
    if (timeout === "body" || timeout === "readback") return {ok:true,status:200,headers:new Headers(),json:async () => { throw Object.assign(new Error("body"), {code:"UND_ERR_BODY_TIMEOUT"}); }};
    return Response.json({ data: { createCommitOnBranch: { commit: { oid } } } });
  }

  throw new Error("Unexpected request: " + method + " " + url);
};
`;
