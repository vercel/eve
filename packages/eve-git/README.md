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

To contribute `git__gh` with authenticated `gh`, `git`, and `gh-signed-commit` commands, configure `github` with `principalType`, an `authorize(request)` callback, a token source (`connector` for Vercel Connect, `getToken` / `gitHubAppTokenProvider()` for non-Connect app tokens, or `authorization` for non-Connect user tokens), and either `broker(sandbox, rules)` (default `"firewall"` delivery) or `delivery: "command"` for Docker and custom sandboxes. Set `host` (and optionally `apiBaseUrl`) for GitHub Enterprise Server or `*.ghe.com`. Install the executables with `installCodeTooling` from `eve/extensions/code/sandbox`.

An optional `attribution(ctx)` callback returns the `{ name, email }` co-author for the current turn, or `null`. `git__gh` appends its `Co-authored-by` trailer to `gh-signed-commit` messages, to `gh pr create`, `gh pr comment`, `gh pr review`, and `gh issue comment` bodies, and to the `body` field of `gh api` calls to comment, review, or reply endpoints.

On GitHub.com, `git__pr` checks the PR's artifact list through `gh api` before sharing verification evidence. This needs no extra eve configuration or CLI extension. A list response (even `[]`) confirms read access, not write permission. If the check or upload fails, the agent keeps the published PR. See [GitHub's preview requirements](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts).

## Validate

The scenario tests use `jq` to run the skill's API filters against local responses.

```sh
pnpm --filter @eve/git typecheck
pnpm --filter @eve/git test
pnpm --filter @eve/git test:scenario
```
