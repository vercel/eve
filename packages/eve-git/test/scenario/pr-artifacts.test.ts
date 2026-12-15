import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { prSkillMarkdown } from "../../extension/lib/github-guidance.ts";
import { parseCommand } from "../../extension/lib/github-shell.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);
const pull = "repos/acme/widgets/pulls/42";

function recipe(github: boolean) {
  const commands = prSkillMarkdown(github)
    .replaceAll("OWNER/REPO", "acme/widgets")
    .replaceAll("/PR", "/42")
    .replaceAll("HEAD_OID", head)
    .replaceAll("BASE_OID", base)
    .replaceAll("ARTIFACT", "7")
    .replaceAll("REPORT_PATH", "/tmp/eve report.md")
    .split("\n")
    .filter((line) => line.startsWith("gh api "))
    .map(parseCommand);
  return (path: string) => {
    const endpoint = pull + path;
    const argv = commands.find((args) => args.includes(endpoint));
    assert.ok(argv, `missing gh api command for ${endpoint}`);
    return argv;
  };
}

function output(argv: string[], response: unknown) {
  const index = argv.indexOf("--jq");
  assert.notEqual(index, -1);
  return execFileSync("jq", ["-cr", argv[index + 1]], {
    encoding: "utf8",
    input: JSON.stringify(response),
  }).trim();
}

const api = recipe(true);

test("an empty artifact list allows publication, but an error response does not", () => {
  const probe = api("/artifacts?per_page=1");
  assert.equal(output(probe, []), "true");
  assert.equal(output(probe, [{ body: "not for the probe" }]), "true");
  assert.equal(output(probe, { message: "Not Found" }), "false");
});

test("shell and brokered publication check the tested refs and update a named report", () => {
  const check = api("");
  const publish = api("/artifacts/eve-validation");
  const shell = recipe(false);
  assert.deepEqual(shell(""), check);
  assert.deepEqual(shell("/artifacts/eve-validation"), publish);
  const pr = { state: "open", head: { sha: head }, base: { sha: base } };
  assert.equal(output(check, pr), "true");
  assert.equal(output(check, { ...pr, state: "closed" }), "false");
  assert.equal(output(check, { ...pr, head: { sha: "other" } }), "false");
  assert.equal(output(check, { ...pr, base: { sha: "other" } }), "false");

  assert.equal(publish[publish.indexOf("--method") + 1], "PUT");
  assert.ok(publish.includes("type=generic"));
  assert.ok(publish.includes(`commit_oid=${head}`));
  assert.equal(publish[publish.indexOf("-F") + 1], "body=@/tmp/eve report.md");
  assert.equal(output(publish, { commit_oid: head, number: 7 }), "7");
  assert.equal(output(publish, { commit_oid: base, number: 7 }), "");
  assert.equal(output(publish, { commit_oid: head }), "");
});

test("review filters out unassociated reports and rechecks the version when opening one", () => {
  const list = api(`/artifacts?commit_oid=${head}&per_page=10`);
  const read = api("/artifacts/7?per_page=1");
  const current = { number: 7, name: "results", commit_oid: head, body: "current" };
  const stale = { ...current, commit_oid: base, body: "stale" };
  const results = output(list, [current, stale, { ...current, commit_oid: null }]);
  assert.deepEqual(JSON.parse(results), [{ number: 7, name: "results" }]);
  assert.deepEqual(JSON.parse(output(read, { artifact: current })), {
    body: "current",
    truncated: false,
  });
  assert.equal(output(read, { artifact: stale }), "");
});
