# eve/extensions/git

`eve/extensions/git` is an eve extension for GitHub work. It contributes GitHub instructions, a `pr` skill, the `AGENTS.md` of each repository the agent clones, and, with `github` config, an authenticated `gh` tool with signed commits.

It ships inside the `eve` package. This private `@eve/git` workspace package is its source of truth: eve's build copies `extension/` into `packages/eve/src/extensions/git/extension` and publishes it with these entry points:

- `eve/extensions/git`: the extension
- `eve/extensions/git/tools`: the `gh` tool, for agents that mount it directly
- `eve/extensions/git/sandbox`: GitHub shell execution, approval, and input-error helpers (`executeGitHubShell`, `githubShellApproval`, `GitHubCommandInputError`, `isGitHubCommandInputError`), plus Git sandbox image constants (`DEFAULT_EVE_GIT_SANDBOX_IMAGE`, `VERCEL_EVE_GIT_SANDBOX_IMAGE`)

## Mount

```ts
// agent/extensions/git.ts
import git from "eve/extensions/git";

export default git({});
```

`git({})` assumes the agent's shell has GitHub credentials. The instructions point the agent at the `gh` and `git` CLIs in `bash`, and `git__pr` commits, pushes, and opens a draft with `gh pr create --draft`. No tool is contributed.

To broker GitHub access through Connect instead, configure `github` with `connector`, `principalType`, a `broker(sandbox, rules)` callback, and an `authorize(request)` callback. The extension then contributes `git__gh`, which runs one `gh`, `git`, or `gh-signed-commit` command per call, with an optional `owner` or `owner/name` `repository`, and only when `authorize` returns `true`; `authorize` is the only access control. Malformed command inputs and commands the attribution footer cannot be applied to throw `GitHubCommandInputError` (detectable with `isGitHubCommandInputError` from `eve/extensions/git/sandbox`), whereas an `authorize` refusal throws a plain `Error`. With `principalType: "app"`, `authorize` receives `{ argv, auth, owner, repository, token }`, the installation token is scoped to the declared repository (or to the owner's installation when only an owner is declared), and an optional `permissions` array narrows the installation permissions each minted token carries (such as `["contents:write"]`; omit it for every permission the App holds). With `principalType: "user"`, it receives `{ argv, auth, repository, token }`; one unscoped user grant serves every repository, so `repository` is always `null` in the callback. Use app tokens with a full `owner/name` declaration for repository allowlists, or authorize through `auth` only when the caller may use their full GitHub access. The broker callback installs the supplied GitHub header-transform rules for the command, then receives `null` to remove the lease. It must preserve the consumer's other network rules. Sandbox processes receive a placeholder token, not the real credential; other processes running as the sandbox user can read and use it while the command runs. `git__pr` switches to `gh-signed-commit` for repositories that require verified signatures, including `gh-signed-commit --merge <ref>` to bring a branch up to date with another GitHub ref (resolving conflicts locally with `git merge <ref>` and publishing the staged result via `gh-signed-commit`). Install the executables with `installCodeTooling` from `eve/extensions/code/sandbox`.

An optional `attribution(ctx)` callback returns the `{ name, email, commentFooter? }` co-author for the current turn, or `null`. `git__gh` appends its `Co-authored-by` trailer to `gh-signed-commit` messages, `gh pr create` bodies, and (when `commentFooter` is omitted) comments and reviews. When `commentFooter` is set to a single Markdown line (such as `<sub>Sent using V</sub>`), it ends comments, reviews, review replies, and closing or reopening comments instead, and commands that cannot carry the footer (such as stdin comment bodies or GraphQL comment mutations) are refused with `GitHubCommandInputError`.

On GitHub.com, `git__pr` checks the PR's artifact list through `gh api` before sharing verification evidence. This needs no extra eve configuration or CLI extension. A list response (even `[]`) confirms read access, not write permission. If the check or upload fails, the agent keeps the published PR. See [GitHub's preview requirements](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts).

## Validate

The scenario tests use `jq` to run the skill's API filters against local responses.

```sh
pnpm --filter @eve/git typecheck
pnpm --filter @eve/git test
pnpm --filter @eve/git test:scenario
```
