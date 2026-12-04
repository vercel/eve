# eve/extensions/git

`eve/extensions/git` is an eve extension for GitHub work. It contributes GitHub instructions and a `pr` skill and, with `github` config, an authenticated `gh` tool with signed commits.

It ships inside the `eve` package. This private `@eve/git` workspace package is its source of truth: eve's build copies `extension/` into `packages/eve/src/extensions/git/extension` and publishes it with these entry points:

- `eve/extensions/git`: the extension
- `eve/extensions/git/tools`: the `gh` tool, for agents that mount it directly
- `eve/extensions/git/sandbox`: GitHub shell execution, signed-commit, and guidance helpers

## Mount

```ts
// agent/extensions/git.ts
import git from "eve/extensions/git";

export default git({});
```

`git({})` assumes the agent's shell has GitHub credentials. The instructions point the agent at the `gh` and `git` CLIs in `bash`, and `git__pr` commits, pushes, and opens a draft with `gh pr create --draft`. No tool is contributed.

To broker GitHub access through Connect instead, configure `github` with `connector`, `principalType`, a `broker(sandbox, rules)` callback, and an `authorize(request)` callback. The extension then contributes `git__gh`, which runs one `gh`, `git`, or `gh-signed-commit` command per call, with an optional `owner` or `owner/name` `repository`, and only when `authorize` returns `true`; `authorize` is the only access control. With `principalType: "app"`, `authorize` receives `{ argv, auth, owner, repository, token }`, and the installation token is scoped to the declared repository, or to the owner's installation when only an owner is declared. With `principalType: "user"`, it receives `{ argv, auth, repository, token }`; one unscoped user grant serves every repository, so `repository` is always `null` in the callback. Use app tokens with a full `owner/name` declaration for repository allowlists, or authorize through `auth` only when the caller may use their full GitHub access. The broker callback installs the supplied GitHub header-transform rules for the command, then receives `null` to remove the lease. It must preserve the consumer's other network rules. Sandbox processes receive a placeholder token, not the real credential. `git__pr` switches to `gh-signed-commit` for repositories that require verified signatures. Install the executables with `installCodeTooling` from `eve/extensions/code/sandbox`.

An optional `isolation: { user }` runs each brokered command as that dedicated sandbox user instead of the agent's user, with its own `HOME` and XDG directories. The user owns the workspace while the command runs, so `git commit`, `fetch`, and clones can write to it, and the workspace goes back to its owner afterwards. Brokered `git` ignores system and global config and attributes, and the command is refused when a repository's config sets a key outside a short allowlist (core repository settings, `remote.*` URLs and refspecs, `branch.*` tracking, `user.name`, `user.email`), such as `filter.*`, `include.path`, or `gpg.program`; the error names the key to remove. It is also refused when users other than root and the dedicated user can write to a workspace directory or one of the workspace's parent directories. Commits take their identity from repository config. Isolation needs a provider that runs privileged commands (Vercel Sandbox), an image where the user exists, and an agent user without root access.

An optional `attribution(ctx)` callback returns the `{ name, email }` co-author for the current turn, or `null`. `git__gh` appends its `Co-authored-by` trailer to `gh-signed-commit` messages and to `gh pr create` bodies passed with `--body` or `--body-file`.

## Validate

```sh
pnpm --filter @eve/git typecheck
pnpm --filter @eve/git test
pnpm --filter @eve/git test:scenario
```
