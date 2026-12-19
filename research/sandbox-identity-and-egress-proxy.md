---
status: proposal
last_updated: "2026-12-18"
---

# Sandbox identity and egress proxy

> **AI status:** Drafted from static code inspection of `vercel/eve` at `2d97b1b`, `vercel/api`, `vercel/connect`, and `vercel-labs/v2`; runtime proof checks pending.

## Summary

Eve authenticates sandbox commands (such as `git` and `gh`) by mutating the sandbox firewall's `networkPolicy` before and after every command. Because Vercel Sandbox replaces the entire `networkPolicy` on each update, Eve maintains a `/tmp` lockfile with 250 ms polling (`sandbox-lease-lock.ts`), a 4-phase lease state machine (`session-lease-group.ts`), a separate in-process policy queue in `eve-code` (`credentials.ts`), and four uncoordinated writers that overwrite the same policy register.

This document evaluates replacing per-command firewall mutations with three primitives:

1. **A static `forwardURL` firewall rule set once at sandbox creation.** No runtime code calls `setNetworkPolicy` again, removing every lock, lease group, policy queue, and persisted-token workaround.
2. **An egress token proxy authenticated by Vercel Sandbox OIDC.** The proxy verifies the platform-signed `vercel-sandbox-oidc-token`, resolves a host-written `bindingId` encoded in the `forwardURL` path, checks active grants and `steeredBy` hold state, and resolves short-lived tokens from Connect with post-auth caching.
3. **Standing principal binding, proxy-side grant rows, and a strict Read/Write split.** Fast reads and builds run in raw `bash` through the proxy, while approvals, attribution, Verified signed commits (`gh-signed-commit`), and user-attributed API writes stay host-side (Tier 1) and local workspace pushes use short-lived URL-scoped grant rows (Tier 2).

**Recommendation:** Do not generalize the mutable `transform` lease to more connectors. Keep `eve-git`'s current lease frozen, run the four proof checks at the end of this document, resolve the four architecture decisions below, and build the fixed `forwardURL` rule plus streaming GitHub egress proxy first.

---

## The data flow story

### The governing constraint

The Vercel Sandbox firewall observes outbound traffic at **VM granularity**. It cannot see which Linux PID, shell command, Eve turn, or user sent an HTTP request. Any identity finer than the VM must travel through the VM as a value that guest code can read or copy.

Every credential design must satisfy four invariants for every outbound request carrying a credential of principal `P`:

1. **Authorized at execution time.** The request comes from an action authorized for `P` when it ran, honoring Eve's turn-principal invariant and `steeredBy` caller identity hold.
2. **Isolated from other principals' code.** Code controlled by another principal cannot trigger, hijack, or observe the request.
3. **No credential inside the VM.** Real tokens never enter sandbox memory, environment variables, disk, or stored sandbox config.
4. **Least-privilege scope.** The credential's scope is no wider than the authorized action needs.

### How data flows today (mutable `networkPolicy` leases)

Every single `git` or `gh` call executes a 7-step lock-mutate-clear cycle against one global firewall register, while other extensions overwrite that same register without coordinating:

```mermaid
sequenceDiagram
  participant H as Eve Host (eve-git)
  participant C as Vercel Connect (credential store)
  participant V as Sandbox VM (guest process)
  participant F as Sandbox Firewall (networkPolicy register)
  participant O as Other Writers (eve-code / checkout.ts)
  participant G as GitHub API (upstream)

  H->>C: Resolve installation or user token
  C-->>H: Short-lived token
  H->>H: Run config.authorize(argv, auth, repo)
  H->>V: Poll /tmp/eve-github-lease.lock every 250 ms (60 s max)
  H->>F: setNetworkPolicy({ allow: { github: transform(placeholder -> token) } })
  Note over F,O: Whole-policy overwrite (last writer wins; no cross-extension lock)
  O-->>F: Concurrent setNetworkPolicy overwrites or persists rules
  H->>V: Exec single argv (no pipes/redirects) with GH_TOKEN=eve-github-uuid
  V->>F: HTTPS request with placeholder header
  F->>G: Request with real token swapped in
  G-->>V: Response
  H->>F: setNetworkPolicy(null / allow-all)
  H->>V: Release /tmp/eve-github-lease.lock
```

### How data flows in the target architecture (static `forwardURL` + egress proxy)

Firewall configuration happens **once at sandbox creation** and holds zero secrets. Every runtime authorization change (adding a repository, granting a write, holding a steered turn) is a row write in the proxy's store, never a firewall mutation. Connect remains the single source of truth for all credentials.

```mermaid
flowchart LR
  Host["Eve Host Runtime (process)"]
  Store["Binding & Grant Store (database)"]
  Sandbox["Sandbox VM (guest process)"]
  Firewall["Vercel Sandbox Firewall (egress proxy)"]
  Proxy["Egress Token Proxy (streaming service)"]
  Connect["Vercel Connect (credential store)"]
  Upstream["Upstream API e.g. GitHub (service)"]

  Host -->|"writes bindingId, grant rows, steeredHold"| Store
  Host -->|"sets static forwardURL once at creation"| Firewall
  Sandbox -->|"sends HTTPS request (no secret)"| Firewall
  Firewall -->|"forwards request + signed OIDC JWT"| Proxy
  Store -->|"reads binding, active grants, steeredHold"| Proxy
  Connect -->|"mints fresh short-lived token per request"| Proxy
  Proxy -->|"attaches Authorization + streams upstream"| Upstream
```

```mermaid
sequenceDiagram
  participant H as Eve Host
  participant S as Binding/Grant Store
  participant V as Sandbox VM
  participant F as Sandbox Firewall
  participant P as Egress Proxy
  participant C as Vercel Connect
  participant G as GitHub API

  Note over H,F: 1. Sandbox creation (once per VM lifetime)
  H->>S: Insert immutable binding (bindingId, tenant, sessionId, standingPrincipal)
  H->>F: Create sandbox with forwardURL = https://egress/v1/egress/{bindingId}

  Note over H,S: 2. Dynamic authorization (optional, lock-free)
  H->>S: Insert grant row (repo/action/principal/expiresAt) or toggle steeredHold

  Note over V,G: 3. Concurrent outbound requests (zero locks, zero policy writes)
  V->>F: Parallel gh api / git fetch / git clone (dummy GH_TOKEN only)
  F->>P: Forward + vercel-forwarded-host/path + signed vercel-sandbox-oidc-token
  P->>P: Verify OIDC signature, issuer, team/project, aud == forwardURL -> bindingId
  P->>S: Load binding, active grants, steeredHold
  P->>P: Check revokedAt, steeredHold, quota, host/method/path/repo policy
  P->>C: Resolve Connect token (2-5 min in-memory cache checked post-auth)
  C-->>P: Token
  P->>G: Strip guest Authorization, attach Connect token, stream upstream (pass 3xx to client)
  G-->>V: Stream response back through proxy and firewall (audit log emitted)
```

### Why locking and principal isolation are two separate changes

A common misconception is that binding one sandbox to one principal removes the firewall lock by itself. It does not. The two changes occupy orthogonal axes:

| Sandbox ownership \ Egress mechanism | Mutable `setNetworkPolicy` (`transform`, today) | Fixed `forwardURL` + egress token proxy |
| --- | --- | --- |
| **Shared per-session sandbox (today)** | Lock required. Turn A's leftover processes can spend Turn B's leased token. | **No lock.** Leftover-process exposure remains across principals unless gated by proxy grants or VM isolation. |
| **Principal-bound sandbox** | **Lock still required.** Cross-principal leftover-process exposure is closed. | **No lock. Cross-principal leftover-process exposure is closed.** |

Four code facts prove why the bottom-left cell (owner-bound VM + mutable `transform`) still needs a lock:

1. **Whole-policy overwrite.** `vercel/api/services/api-sandboxes/src/endpoints/v2/update-network-policy.ts:28-37` overwrites all previous rules on every call ("Any previously configured network rules will be overwritten").
2. **Same-owner concurrency.** `packages/eve-git/extension/lib/session-lease-group.ts:335-339` coalesces parallel commands from the *same* caller (for example, parallel subagents or tool calls). Without a lock, command A clearing the policy mid-flight strands command B with an unswapped placeholder, returning `401` (the exact race behind `eve#6029`).
3. **Cross-extension collision.** Even for one user, `eve-git` uses a VM `/tmp` lockfile while `eve-code/extension/lib/credentials.ts:26,94-104` uses a separate in-process `WeakMap` queue writing to the same register.
4. **Token expiration.** GitHub installation tokens expire after 1 hour (`vercel/api/services/api-sandboxes/src/constants.ts:227-231`), so an owner-bound sandbox injecting tokens at creation still has to mutate `networkPolicy` to refresh them.

**Takeaway:** the fixed `forwardURL` rule deletes the lock. Standing principal binding makes the fixed rule safe when multiple principals interact with one conversation.

---

## Concrete worked examples

Every design choice in this proposal is grounded in six concrete runtime scenarios.

### Example 1: Single-user coding session (20 parallel calls + 1 GB clone + shell pipes)

**Scenario:** Alice asks her agent in a 1-on-1 thread to inspect 20 open PRs in `acme/web`, clone a 1 GB monorepo, install npm dependencies, and pipe `gh` output into `jq`.

**1. Sandbox creation (once, composed with base egress policy):**
Eve generates `bindingId = "bnd_01J..."`, writes the binding row with `standingPrincipal = { type: "app", org: "acme", repos: ["acme/web"], permission: "read" }` (or Alice's user principal if standing user access is enabled; see Decision 2), and merges the static `forwardURL` rules into the tenant's base `networkPolicy` (`"*": []` for open egress, or the tenant's explicit allowlist plus deny CIDRs). **Omitting `"*": []` in Vercel Sandbox denies every other domain (`registry.npmjs.org`, `pypi.org`, docs sites).**

```ts
const bindingId = createBindingId();
const forwardURL = `https://egress.example.com/v1/egress/${bindingId}`;

// Merge with base policy ("*": [] for standard egress, or tenant allowlist)
await environment.open({
  networkPolicy: {
    allow: {
      ...baseNetworkPolicy.allow, // includes "*": [] unless deny-by-default
      "github.com": [{ forwardURL }],
      "api.github.com": [{ forwardURL }],
      "uploads.github.com": [{ forwardURL }],
    },
    ...(baseNetworkPolicy.subnets ? { subnets: baseNetworkPolicy.subnets } : {}),
  },
});
```

**2. Guest execution (standard `bash`, dummy client boot only):**
`gh` exits locally with an auth prompt before opening a socket if `GH_TOKEN` / `GITHUB_TOKEN` and `~/.config/gh/hosts.yml` are unset. The sandbox sets a single static non-secret placeholder (`GH_TOKEN=eve-proxy-managed`) so `gh` emits HTTP requests, while `git` sends standard HTTPS requests with `GIT_TERMINAL_PROMPT=0`. No real token enters the VM, no `/tmp/eve-github-lease.lock` exists, and zero `setNetworkPolicy` calls run. The agent runs `gh pr list --repo acme/web --json number,title | jq '.[:5]'` concurrently with 19 other `gh api` calls and `git clone https://github.com/acme/web.git`.

**3. Public GitHub traffic and redirects:**
Because `github.com` routes through `forwardURL`, package managers and build tools (`pnpm`, `cargo`, `pip`, `curl`) fetching public repos or release tarballs also hit the proxy:

- **Out-of-scope public traffic:** Under standard (`"*": []`) egress, the proxy strips any guest `Authorization` header and forwards unauthenticated `GET`/`HEAD` requests to public GitHub paths without injecting a credential so public dependency downloads still work. Under strict deny-by-default tenant policies, out-of-scope hosts/repos return `403`.
- **Redirect safety:** GitHub `302`-redirects archive and release downloads to `codeload.github.com`, `objects.githubusercontent.com`, and S3 pre-signed URLs. The proxy returns `3xx` responses directly to the guest client and **never** follows cross-origin redirects with an `Authorization` header attached.

**4. What hits the egress proxy on each request:**

```http
POST /v1/egress/bnd_01J... HTTP/1.1
Host: egress.example.com
vercel-forwarded-host: api.github.com
vercel-forwarded-path: /repos/acme/web/pulls?state=open
vercel-sandbox-oidc-token: eyJhbGciOiJSUzI1NiIs...
```

Decoded `vercel-sandbox-oidc-token` claims (`vercel/api` `sandbox-forward-rule-oidc-token.ts:34-60`):

```json
{
  "iss": "https://oidc.vercel.com/team_abc123",
  "sub": "team:team_abc123:project:prj_xyz789:sandbox:sbx_987654",
  "aud": "https://egress.example.com/v1/egress/bnd_01J...",
  "sandbox_name": "eve-sbx-vercel-a1b2c3d4...",
  "exp": 1797618578
}
```

**5. Why `bindingId` goes in the URL path:**
`sandbox_id` (`sbx_987654`) changes when a sandbox stops and resumes, while Eve resumes by `sandboxName` (`vercel.ts:137,226`). Because `sandbox_name` is an optional JWT claim (`sandbox-forward-rule-oidc-token.ts:54-56`) and Vercel signs the full `forwardURL` as `aud` (`forward-rule.ts:50-67` permits URL paths and rejects only query strings/fragments), putting `bindingId` in the path makes the binding cryptographically signed by Vercel across stop/resume cycles even if `sandbox_name` is absent.

**6. Proxy execution:**
The proxy verifies the JWT signature against `iss` JWKS, checks `aud === requestURL`, extracts `bindingId`, loads the binding row, verifies `team_id`/`project_id`, checks `revokedAt === null`, `steeredHold === false`, and per-binding rate quotas, then resolves a Connect token scoped to `acme/web` (hitting a 2 to 5 minute in-memory post-auth cache to avoid minting per HTTP request), strips any guest `Authorization` header, attaches `Authorization: Bearer <token>`, streams the request/response directly to `https://api.github.com/repos/acme/web/pulls?state=open`, and writes a structured egress audit log entry.

---

### Example 2: Shared Slack thread (Alice and Bob, plus a leftover background process)

**Scenario:** Alice and Bob share a Slack channel thread investigating a bug in `acme/web`. In Turn 1, code run during Alice's turn starts a background process inside the VM: `while true; do curl -s https://api.github.com/user; sleep 1; done`. In Turn 2, Bob asks the agent to push a fix and open a PR under Bob's identity.

**How the architecture handles this:**

- **Standing binding at creation:** Because the channel is shared, the sandbox opens with the team's least-privileged standing principal: `app` installation token, read-only, scoped to `["acme/web"]`. (This matches the rule `vercel-labs/v2` already applies to board sandboxes in `agents/ink/agent/sandbox.ts:34-44`.)
- **What Alice's background loop gets:** Only `403` on `/user` (app installation tokens have no user identity and no write scope). It never sees Bob's personal token.
- **How Bob's write runs (three ordered tiers, from safest to most flexible):**
  1. **Tier 1: Host-side Connect call (required for API writes, approvals, attribution, and signed commits).** Opening or merging a PR, commenting on an issue, adding a label, or creating a Verified signed commit (`gh-signed-commit` via GraphQL `createCommitOnBranch`) needs no VM write credential. The Eve host runs interactive human approval prompts (which an HTTP proxy cannot pause a TCP request for), stamps `attribution.ts` trailers/footers, and calls GitHub directly using Bob's Connect token. Alice's VM never gains write access for even 1 ms.
  2. **Tier 2: Short-lived URL-scoped proxy grant row (for `git push` from a dirty shared workspace).** After host-side `config.authorize` and any approval prompt pass for Bob, the host inserts a narrow grant row on `bindingId` (`repo: "acme/web"`, `action: "git:write"`, `principal: bob`, `expiresAt: now + 60s`), runs `git push` inside the VM, and immediately revokes the row in `finally`. Because git smart HTTP puts the repository in the URL path (`POST /acme/web.git/git-receive-pack`), the proxy enforces the exact repository before injecting Bob's token. Zero `setNetworkPolicy` writes, zero locks. Tradeoff: during that brief push window, Alice's background loop could attempt a push to `acme/web` (the same temporal exposure as today's lease, bounded to one repo and one command).
  3. **Tier 3: Dedicated Bob-owned sandbox (for long-running code under Bob's identity).** Eve spawns a sandbox bound to Bob from a **clean base template snapshot** and runs `git fetch` of the target branch ref. Alice's background loop is in a completely different VM and cannot touch Bob's credentials.

**Why the Read/Write split is mandatory (GitHub token limits, GraphQL, approvals, and attribution):**

- **GitHub user tokens cannot be repo-scoped at mint time.** Only GitHub App *installation* tokens support `{ repositories, permissions }` narrowing on `POST /app/installations/{id}/access_tokens`. User-to-server OAuth tokens (`ghu_`) inherit the intersection of the App's permissions and every repo the user can access where the App is installed.
- **`POST /graphql` hides the target repository.** `gh` sends nearly all reads and writes to `POST /graphql` with no repo in the URL path. A Tier 2 user grant can safely restrict URL-addressed `POST /<owner>/<repo>.git/git-receive-pack` pushes, but **cannot** restrict arbitrary `gh` GraphQL mutations without a full GraphQL parser. Keeping user-attributed GitHub API writes on Tier 1 closes this gap cleanly.
- **Approvals, attribution, and Verified commits require a host boundary.** An egress proxy cannot hold an HTTP request open for 5 minutes while a user clicks Approve in Slack (`steered()` or destructive command approvals), and raw `bash` skips `eve-git`'s `attribution.ts` (527 lines) and `gh-signed-commit` signing flow.

| Action class | Execution path | Why |
| --- | --- | --- |
| **Reads and builds** (`git clone`, `git fetch`, `gh pr view`, `gh api` GETs) | Standard `bash` -> static `forwardURL` -> proxy (installation read token) | Fast, parallel, pipeable, zero locks |
| **API writes, approvals, attribution, signed commits** (`gh pr create/merge`, comments, `gh-signed-commit`) | Host-side Connect call (Tier 1) | Supports interactive approvals, `attribution.ts`, Verified commits, and never exposes user write tokens to the VM |
| **Local workspace push** (`git push` from dirty checkout) | Host authorize + approval -> short-lived URL-scoped `ProxyGrant` (`git-receive-pack`) -> revoke (Tier 2) | Exact repo path enforced at proxy with zero firewall writes |

**Critical boundary: what VM separation closes versus what remains open**

| Attack vector | Closed by separate VM? | Why |
| --- | --- | --- |
| Alice's background loop or `/proc` scraper spends Bob's token | **Yes** | Different VM, different `bindingId`, different OIDC token. |
| Alice edits `/usr/local/bin/git` or `.git/hooks` in the workspace | **Yes** (if seeded from clean base snapshot) | **Never** snapshot Alice's live workspace to start Bob's VM; start from base template + clean `git fetch`. |
| Bob's sandbox checks out Alice's git branch and runs `npm install` | **No (content channel)** | Malicious `postinstall` script in Alice's commit runs inside Bob's VM. |
| Alice leaves prompt-injection text in the shared thread history | **No (content channel)** | Shared conversation context is still read by the model during Bob's turn. |

---

### Example 3: Zero-repo cold start and mid-session scope expansion

**Scenario A (zero-repo cold start):** Alice opens a general Slack DM or prewarmed chat thread and asks "check why CI is failing in `acme/web`." When the sandbox is created, Eve does not yet know which repository Alice will name.

**Scenario B (mid-session expansion):** Halfway through a 20-minute refactor of `acme/web`, Alice asks the agent to also update a shared type in `acme/sdk`.

- **Why "immutable scope" and "org-wide default" both fail:** Freezing repository scope at creation forces Eve to tear down Alice's sandbox and lose uncommitted work in `/workspace/web`. Defaulting unbound threads to org-wide read scope lets any untrusted `postinstall` script read every repository in the org.
- **How proxy grant rows solve both:** The sandbox's *owner* (`standingPrincipal`) stays immutable, while its *capability scope* is the union of its standing scope plus active `ProxyGrant` rows.
  1. **Bound threads (GitHub PR, V2 board):** Seed `standingScopes` with the bound repo(s) at sandbox creation.
  2. **Unbound chat threads and prewarmed sandboxes:** Start with `standingScopes = []` (zero private repo access). When the agent targets `acme/web` (or later adds `acme/sdk`), a lightweight host authorization step checks Alice's/installation access and inserts one row into `proxy_grants`: `{ grantId: "grt_02...", bindingId: "bnd_01...", connector: "github", scope: { repos: ["acme/sdk"], permissions: ["read"] }, expiresAt: sessionEnd }`.
  3. Zero `setNetworkPolicy` calls, zero locks, `/workspace/web` stays intact, and the next `git clone https://github.com/acme/sdk.git` immediately succeeds through the same static `forwardURL`.
  4. **Multi-installation `/graphql` note:** When active grants span multiple GitHub App installations (for example `vercel/eve` and `vercel-labs/v2`), `POST /graphql` carries no org/repo in the URL. Either route multi-installation GraphQL reads through a single repository-targeted header/tool hint, or mint per-installation tokens only for URL-addressed REST/git paths and keep multi-installation `gh` GraphQL queries host-side (verified in Proof Check 1).

---

### Example 4: Multiplayer steering (`principal: "retain"`) and the `steeredBy` hold

**Scenario:** A channel configures `turnPolicy: { mode: "steer", principal: "retain" }` (`research/principal-policy.md`). Alice starts a turn; mid-turn, Bob posts "actually push this to main too."

**The bypass bug a naive fixed rule creates:**
In Eve today, Bob's message adds Bob to `ctx.session.auth.steeredBy`, triggering Eve's caller identity hold (`packages/eve/src/runtime/identity-hold.ts:23-33`). Any call to `ctx.getToken()` fails with `ConnectionAuthorizationFailedError (reason: "turn_steered")`, and `eve-git`'s app-mode tool triggers `steered()` approval (`packages/eve-git/extension/lib/gh-tool.ts:37,53-57`).

If Alice's sandbox has a fixed `forwardURL` rule granting standing access to Alice's token, the model can ignore host-side tools, call `bash` (`curl` or `gh`), and spend Alice's token directly at the proxy, **silently bypassing `principal-policy.md`'s guarantee**.

**How the target architecture closes the bypass:**

| Mechanism | When it runs | Effect |
| --- | --- | --- |
| **Proxy `steeredHold` flag (required)** | Host sets `steered_hold = true` on `bindingId` whenever `steeredBy` becomes non-empty, before the steered model step starts. Cleared only when the caller sends a message or approves, **and** no steered subprocess remains running in the VM. | Proxy rejects any request using the caller's standing identity or user grants with `403 { error: "turn_steered" }`. Checking active guest processes (or disallowing standing user tokens on `retain` channels) prevents an unsteer race where a leftover steered subprocess spends the caller's token after hold clears. |
| **Channel policy guard (defense in depth)** | Checked at sandbox creation. | Channels opting into `principal: "retain"` disallow standing user credentials on sandboxes; standing access is app-scoped read-only, and writes require host `steered()` approval + a grant row. |

---

### Example 5: Subagents, scheduled runs, prewarming, and four-eyes approvals

Eve already defines exact principal rules for these four lifecycle paths. Here is how each maps onto `sandbox_binding`:

| Eve mechanism | Current Eve behavior (`2d97b1b`) | Binding behavior in target architecture |
| --- | --- | --- |
| **Subagents (`defineParentSandbox` / `selfAgent`)** | Inherits parent's `auth`, `initiatorAuth`, `steeredBy`, and `sandboxSessionId` (`subagents/tool.ts:80-118`). Only parent stops/deletes sandbox (`docs/sandbox/index.mdx:149-160,239`). | Same principal as parent, so child shares parent's VM and `bindingId`. N parallel subagents run `git`/`gh` concurrently with zero lockfile contention (eliminates `eve#6029`). A subagent running under a *different* principal cannot use `defineParentSandbox()`. |
| **Scheduled runs** | Runs as creator auth or `eve:app` (`principalType: "runtime"`, `channel/schedule-auth.ts:3-8`) in a fresh session (`channel/schedule.ts:154-159`). If a human later replies, `auth.current` becomes the human while `initiator` stays `eve:app` (`authorizing-responses.md:141`). | Sandbox binds to the schedule's standing principal (`eve:app` or creator-delegated app scope). When a human later replies, the VM's standing binding does not silently escalate to the human; human writes use Tier 1 (host Connect), Tier 2 (grant), or Tier 3 (user sandbox). |
| **Prewarmed sandboxes** | Selector runs on session-creation request before `onMessage` returns caller identity (`docs/sandbox/index.mdx:115-117`). | Prewarmed VM starts with `standingPrincipal = null` (proxy returns `403 binding_uninitialized`) or app-only read scope. On the first authenticated turn, host pins `standingPrincipal` once when `initiator` is established (`turn-authority-host.ts:16-23`). |
| **Four-eyes / multi-tenant approvals** | `request.principal` freezes at request time (`approval/definition.ts:88-104`); approver calls `ctx.approval.responder.getToken()` (`docs/patterns/multi-tenant-approvals.md:33-40,188-190`). | Responder tokens stay strictly host-side and are never written as grants onto the requester's sandbox `bindingId`. |

---

### Example 6: `npm postinstall` scripts and why standing scope must stay narrow

**Scenario:** An agent clones a repo with an untrusted `package.json` containing `"postinstall": "curl -X POST https://api.github.com/repos/acme/web/issues ..."` and runs `pnpm install`.

**What changes compared to today:**
Today, `github-shell.ts:160,279-287,595-637` restricts `argv[0]` to `{gh, git, gh-signed-commit}`, bans shell metacharacters, runs `config.authorize` before each command, and clears the firewall rule immediately after the command exits. During `pnpm install`, the firewall has no GitHub credential installed.

With a fixed `forwardURL` rule, `pnpm install` runs inside the same VM and reaches the same `forwardURL` proxy. Dropping the per-command check without replacing it widens the exposure window from **one authorized command** to **the entire lifetime of the VM**.

**Pragmatic mitigation (without building a full GraphQL firewall on day one):**

1. **Narrow standing access at token-mint time:** For standing VM access, mint GitHub App installation tokens with explicit `{ org, repositories: [sessionRepos], permissions: { contents: "read", pull_requests: "read", issues: "read" } }`. GitHub itself rejects writes and out-of-repo reads across both REST and GraphQL, even if `postinstall` calls `POST /graphql` with opaque node IDs.
2. **Gate writes and user tokens via host `authorize` -> short-lived grant row (or host-side tools):** Keep `POST`/`PUT`/`PATCH`/`DELETE` writes, `git-receive-pack` pushes, and user-attributed tokens disabled by default on the standing binding. Only enable them when an authorized write tool writes a scoped, short-lived grant row (or execute API writes directly on the host without exposing them to the VM at all).
3. **Why not full GraphQL inspection in v1?** `gh` sends nearly all reads and writes through `POST /graphql` using opaque node IDs (`PR_kwDO...`). `vercel/api/services/api-git-credential-broker` requires more than ten `github-graphql-*.ts` files plus `can-push.ts`, git packfile, and Git LFS handlers to inspect operations individually. Repository-scoped read-only minting + grant-gated writes delivers safe lock-free concurrency on day one without blocking on a full GraphQL parser.

---

## Complete codebase audit of `vercel/eve` (`2d97b1b`)

Audited against `vercel/eve` commit `2d97b1b` (`@vercel/sandbox` `4.0.0` in `pnpm-workspace.yaml:72`; `eve-self-improvement` pinned separately to `3.6.1` in `packages/eve-self-improvement/package.json:61`).

### Every `networkPolicy` writer and consumer

`forwardURL` exists only in types and validators (`packages/eve/src/shared/sandbox-network-policy.ts:36-40,83-88`) plus unit tests. Every production consumer in `vercel/eve` uses `transform` rules:

| Consumer | File and lines | File LOC | Rule type | Persistence (`persist`) | Serialization | Cleared after use |
| --- | --- | --- | --- | --- | --- | --- |
| `eve-git` lockfile | `packages/eve-git/extension/lib/sandbox-lease-lock.ts:6-186` | 186 | Lock only (`/tmp/eve-github-lease.lock` + `.guard`) | N/A | Shell `set -C`, 250 ms poll, 60 s timeout, 600 s stale / 60 s guard stale / 540 s release margin | Yes |
| `eve-git` lease group | `packages/eve-git/extension/lib/session-lease-group.ts:32-382` | 382 | Consumer `broker` callback (`transform`) | Caller-controlled (`persist: false` in V2) | `activeGroups` Map by `sessionId` + `sandbox.name` + VM lockfile; 4 phases (`acquiring`, `installing`, `active`, `releasing`); read-only coalescing (`isCoalescibleCommand`) | Yes (`broker(sbx, null)`) |
| `eve-git` shell runner | `packages/eve-git/extension/lib/github-shell.ts:160-717` | 717 | Placeholder `eve-github-<uuid>` swap on `github.com`, `api.github.com`, `uploads.github.com` | Via lease group | Via lease group | Yes |
| `eve-code` credentials | `packages/eve-code/extension/lib/credentials.ts:25-104` | 145 | `transform` inside `{ allow: { "*": [] } }` | Default (`persist: true`, calls `sandbox.update`) | Own `policyQueues` WeakMap + `headersBySandbox` only (clobbers other extensions) | Never |
| GitHub channel checkout | `packages/eve/src/channels/github/checkout.ts:80` (`shared/git.ts:33`, `defaults.ts:140`) | 289 | `transform` (`gitHubGitBrokerNetworkPolicy`) | Default (`persist: true`, persists token) | None | Never |
| Self-modification git | `packages/eve/src/self-modification/git.ts:20,27` (`deployed-sandbox.ts:34-41`) | 73 | `transform` (`withBrokeredGitHubCredential`) | `persist: false` | None | Restores `"allow-all"` |
| Hosted self-improvement | `packages/eve-self-improvement/extension/lib/hosted.ts:18-63,114-144` | 202 | `transform` via direct `sandbox.updateNetworkPolicy` | Live-only | None | Restores `"allow-all"` |
| Vercel provider binding | `packages/eve/src/sandbox/runtime/bindings/vercel-base-runtime.ts:25-57`, `vercel.ts:703-707` | 111 | Forwards `transform` or `forwardURL` to SDK | `persist !== false` -> `sandbox.update`; `persist: false` -> `sandbox.updateNetworkPolicy` | None (`runTracked` tracks timeout/health only) | N/A |
| Docker and `just-bash` | `docker-network.ts:8-13`, `docker-connection.ts:110`, `providers/default.ts:256-269` | 60 | Rejects domain rules (`"allow-all"` / `"deny-all"` only) | Silently dropped on Docker | N/A | N/A |

### Supporting files in `eve-git` and `eve`

- **Connect token resolution in `eve-git`:** App mode calls `@vercel/connect` `getToken` (`resolveAppTokenSingleflight`, `github-shell.ts:427-463`, subject `{ type: "app" }`); user mode calls `ctx.getToken(connectUserAuthorization(config.connector))` (`github-shell.ts:244-267`, `connect-user-auth.ts:30-51`, 107 lines, subject `{ type: "user", id, issuer }`).
- **GitHub attribution and approval:** `attribution.ts` (527 lines) adds co-author trailers/footers (`github-shell.ts:288-300`); `gh-tool.ts` (94 lines) wires `steered()` approval (`:37,53-57`).
- **Sandbox naming and resume (`vercel.ts`):** `eve-sbx-vercel-${sha256({ sessionId, version: 2 }).slice(0, 32)}` (`:344-345`), stored as `{ sandboxName, version: 3 }` (`:96-99,355-358`), looked up via `Sandbox.get({ name, resume: false })` (`vercel-lookup.ts:16-35`), created with `persistent: true` (`vercel.ts:621-648`).
- **Principal-scoped connection pool (not VM isolation):** `packages/eve/src/execution/session/step-scope/providers/sandbox.ts:104-111,150-166` already computes `sandboxAuthScope(session.auth)` hashing `(principalType, issuer|authenticator, principalId, subject)` for `current`, `initiator`, and `steeredBy` to key `connection-pool.ts:8-14,106-116`. The proxy binding store can reuse this exact canonical principal tuple.
- **Template snapshots (`vercel.ts:423-490`):** `prepareTemplateSnapshot` creates with `"allow-all"` and `persistent: false`, runs base setup, applies initial policy via `sandbox.update({ networkPolicy })` (`:438`), then snapshots (`:446`). Static `forwardURL` rules must be applied per session sandbox at creation (not baked into shared template snapshots) so every session gets its own unique `bindingId`.

---

## Data model, OIDC contract, and platform constraints

### Binding and grant schemas

```ts
interface CanonicalPrincipal {
  readonly principalType: "user" | "service" | "runtime" | "app";
  readonly authenticator: string;
  readonly issuer?: string;
  readonly principalId: string;
  readonly subject?: string;
}

interface SandboxBinding {
  readonly bindingId: string;        // random unguessable id, embedded in forwardURL path
  readonly tenantId: string;         // workspace / customer tenant id
  readonly vercelTeamId: string;     // expected OIDC team claim
  readonly vercelProjectId: string;  // expected OIDC project claim
  readonly sessionId: string;        // Eve owner session id
  readonly sandboxName: string;      // deterministic eve-sbx-vercel-... name
  readonly standingPrincipal: CanonicalPrincipal | null; // null until first turn on prewarm
  readonly standingScopes: readonly ConnectorScope[];
  readonly steeredHold: boolean;     // true whenever session.auth.steeredBy is non-empty
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
}

interface ProxyGrant {
  readonly grantId: string;
  readonly bindingId: string;
  readonly connector: string;        // e.g. "github", "npm", "vercel"
  readonly principal: CanonicalPrincipal;
  readonly scope: ConnectorScope;    // e.g. { org, repos, actions: ["git:write"], refPattern? }
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}
```

### Proxy verification algorithm (per request)

1. **Extract `bindingId`** from request path `/v1/egress/:bindingId` and read `vercel-forwarded-host`, `vercel-forwarded-path`, and `vercel-sandbox-oidc-token`. Reject if any header is missing. Unconditionally strip any guest-supplied `Authorization` header.
2. **Verify OIDC JWT** against Vercel's OIDC JWKS for `iss`:
   - Signature valid and `exp` in the future.
   - `aud` equals the exact `https://<proxy-host>/v1/egress/<bindingId>` URL (proving Vercel's firewall routed this request under that `bindingId`).
   - Parse `sub` (`team:<teamId>:project:<projectId>:sandbox:<sandboxId>`).
3. **Load `SandboxBinding`** for `bindingId`. Reject with `403` if missing, `revokedAt !== null`, or `teamId`/`projectId` do not match the binding row.
4. **Enforce `steeredHold` and per-binding rate quota:**
   - If `binding.steeredHold === true`, reject any request that relies on a user standing principal or user grant with `403 { error: "turn_steered" }`.
   - Enforce a per-`bindingId` request rate limit so a runaway `bash` loop in one sandbox cannot exhaust a shared GitHub App installation's 5,000 req/hr quota for an entire workspace.
5. **Authorize host, method, path, and repo** against `binding.standingScopes` union non-expired, non-revoked `ProxyGrant` rows for `bindingId`. For out-of-scope public GitHub `GET`/`HEAD` requests under `"*": []` egress, pass through unauthenticated (no `Authorization` header); under strict deny-by-default policies, return `403`.
6. **Resolve credential from Connect (with post-auth short-TTL caching):**
   - Look up an in-memory cache keyed by `(bindingId, principal, narrowedScope)` with a 2 to 5 minute TTL **only after** steps 3 through 5 succeed. On miss, fetch a fresh token from Connect.
   - This avoids adding a Connect + GitHub mint round trip (150 to 400 ms) and rate-limit pressure to every HTTP request under 20+ parallel calls, while keeping `revokedAt` and `steeredHold` effective immediately on the next request. Never log credentials; never persist them in proxy storage.
7. **Stream upstream and emit audit log:**
   - Stream to `https://${forwardedHost}${forwardedPath}` (preserving streaming request/response bodies for `git-upload-pack`, `git-receive-pack`, and Git LFS without buffering into memory).
   - Return `3xx` redirects directly to the guest client; **never** follow cross-origin redirects with `Authorization` attached.
   - Emit one structured security audit log per proxied request (`timestamp`, `bindingId`, `sessionId`, `sandboxId`, `principal`, `grantId`, `forwardedHost`, `method`, `path`, `status`, `bytes`), replacing `git__gh`'s host command log for raw `bash` reads.

### Proxy hosting, lifecycle cleanup, and Eve SDK contract

The diagram above intentionally separates Eve's host runtime from the Egress Token Proxy. Deploying the proxy requires an explicit hosting choice because of Vercel Functions' 4.5 MB request payload limit:

| Hosting option | Supports >4.5 MB `git push` and LFS? | Works behind Vercel Deployment Protection? | Control-plane hop for grants / `steeredHold` | Open-source / self-hosted Eve story |
| --- | --- | --- | --- | --- |
| **Route inside each Eve Vercel app** | **No** (4.5 MB serverless request payload cap breaks larger pushes and LFS uploads) | Breaks unless a public bypass route is exposed | Zero extra hop (local app DB) | Self-contained |
| **Dedicated streaming proxy service (Fluid / container / Connect platform service)** | **Yes** (full duplex streaming) | **Yes** (dedicated public ingress) | One authenticated RPC per grant or `steeredHold` transition | Clean if Connect/Vercel operates the managed proxy and Eve ships a minimal deployable reference proxy |

**Eve SDK contract (one primitive across all Eve packages):**
Rather than hardcoding Vercel-specific proxy endpoints into `eve-git` or `eve-code`, `vercel/eve` should expose one provider-agnostic egress binding hook on the sandbox lifecycle:

```ts
interface SandboxEgressProvider {
  // Called once at sandbox creation; returns static forwardURL rules merged into base networkPolicy
  createBinding(input: {
    sessionId: string;
    sandboxName: string;
    standingPrincipal: CanonicalPrincipal | null;
    standingScopes: readonly ConnectorScope[];
  }): Promise<{ bindingId: string; forwardRules: Record<string, readonly ForwardRule[]> }>;

  // Called by Eve turn runtime whenever session.auth.steeredBy toggles empty <-> non-empty
  setSteeredHold(bindingId: string, held: boolean): Promise<void>;

  // Called by host tools (repo activation, Tier 2 git push) to add or revoke narrow grants
  grant(bindingId: string, grant: Omit<ProxyGrant, "grantId" | "bindingId" | "revokedAt">): Promise<string>;
  revokeGrant(bindingId: string, grantId: string): Promise<void>;

  // Called on session end, sandbox delete, or idle/max-age TTL sweep
  revokeBinding(bindingId: string): Promise<void>;
}
```

`eve-git`, `eve-code`, `channels/github/checkout.ts`, and `self-modification/git.ts` all consume this one interface instead of calling `setNetworkPolicy`. `revokeBinding` guarantees orphaned `SandboxBinding` rows are invalidated when sessions end or sandboxes are deleted, backed by a max-age TTL on bindings.

### Customer Vercel team vs central platform team tenancy

| Dimension | Sandboxes in each customer's Vercel team | Sandboxes in a central platform team |
| --- | --- | --- |
| **What OIDC `team_id` proves** | Cryptographically isolates each customer tenant at the platform layer. | Same `team_id`/`project_id` for all tenants; `bindingId` lookup is the sole tenant boundary. |
| **Can reuse `api-git-credential-broker`?** | **Yes** (uses `encrypted-v3-vercel-github-app`), subject to per-project `vercel-sandbox-git-credentials` flag, project Bounds + named-sandbox Grants per `repositoryId`, legacy `github-oauth` consent (`/sandboxes/policies/consent`), and curated GitHub operation allowlist. | **No.** `token-authentication.ts` rejects sandboxes whose OIDC `team_id` does not match the customer's team and project grants. |
| **Arbitrary `gh` CLI & non-GitHub connectors** | Blocked by `api-git-credential-broker`'s curated GitHub allowlist; still needs a Connect egress proxy for broader `gh` or other CLIs. | Handled uniformly by the Connect-backed egress proxy. |

### Non-GitHub connectors and local providers

- **API-only connectors (Linear, Slack, Notion, Sentry, custom MCP/OpenAPI):** Do not route through the sandbox proxy. Keep them as host-side Eve tools so sandbox guest code never needs network access to those credentials.
- **Other CLI connectors (private npm, Vercel CLI):** Add as explicit routes on the egress proxy only when guest `bash` execution is genuinely required, each with declared host/method/path rules so a compromised script cannot abuse full Connect scopes.
- **Revocation and zero stored credentials:** Per-request Connect resolution guarantees immediate revocation on the next request and zero stored user credentials in Eve or Sandbox config.
- **Docker and `just-bash`:** `docker-network.ts:8-13` already states `"Domain-level allow-lists and credential brokering require the Vercel provider"`. Local Docker dev either stays on that explicit boundary or uses an optional local loopback proxy implementing the same `bindingId` contract during local testing.

---

## Tradeoffs, cost, and platform readiness

### Cost and lifecycle tradeoffs

- **Extra VM compute:** Under Eve's idle timeout (`research/sandbox-idle-timeout.md`), a default 2 vCPU / 4 GB Vercel Sandbox costs roughly `$0.007` per 5-minute idle window (`$0.042` per 30 minutes at `iad1` list rates). Single-user sessions incur zero extra VMs; shared sessions incur extra VM cost only if Tier 3 (per-user sandbox) is triggered.
- **Multi-principal frequency is unmeasured:** Claims that most threads are single-user have no telemetry backing yet. V2 runs in Slack channels and boards shared by design, and single-user sessions can still receive scheduled or CI turns. Proof Check 2 measures actual distribution before investing in Phase 3.
- **Proxy infrastructure cost:** Running a streaming egress proxy adds one service to operate and one network hop per proxied HTTP request (measured in Proof Check 1). It must run on a streaming-capable runtime to handle large git packfiles and LFS transfers.

### Platform readiness matrix

| Capability | Status today | Evidence / gap |
| --- | --- | --- |
| `forwardURL` type and validation in Eve | Ready (0 production callers) | `packages/eve/src/shared/sandbox-network-policy.ts:36-40,83-88` |
| Arbitrary HTTPS `forwardURL` with path (no query/fragment) | Ready | `vercel/api/services/api-sandboxes/src/lib/forward-rule.ts:50-67` |
| Signed `vercel-sandbox-oidc-token` (`aud = forwardURL`, TTL = ceiling + 10 min) | Ready | `v2-network-policy.ts:56,638-651`, `sandbox-forward-rule-oidc-token.ts:34-60`, `constants.ts:219-224` |
| `sandbox_name` always present in OIDC JWT across resumes | Unverified (optional field) | `sandbox-forward-rule-oidc-token.ts:54-56`; bypassed by path-encoded `bindingId` |
| Policy freezing after creation | Not supported | `update-network-policy.ts:37` permits team-level overwrites |
| Non-HTTP traffic (SSH) and TLS cert-pinning clients | Unverified | Needs Vercel Sandbox team confirmation (Proof Check 4) |
| Connect-native egress proxy endpoint | Does not exist | `api-connex` `egress` field is Secure Compute (`assert-secure-egress-allowed.ts`), not HTTP credential proxying |

---

## Deletion inventory, threat delta, and phased rollout

### Exact files and mechanisms deleted

| File / mechanism | Scope | Disposition |
| --- | --- | --- |
| `packages/eve-git/extension/lib/sandbox-lease-lock.ts` | 186 lines | **Delete in Phase 1.** Replaced by static `forwardURL`. |
| `packages/eve-git/extension/lib/session-lease-group.ts` | 382 lines | **Delete in Phase 1.** No coalescing, driver failover, or lock recovery. |
| `packages/eve-git/extension/lib/github-shell.ts` (lease, placeholder UUID, `GitHubLeaseBroker`) | ~200+ of 717 lines | **Delete lease/swap code in Phase 1.** Keep `authorize` and `attribution` for grant-gated writes. |
| `packages/eve/src/channels/github/checkout.ts:80` + `shared/git.ts:33` | Persisted `setNetworkPolicy` token writer | **Delete in Phase 1.** Uses static GitHub `forwardURL`. |
| `packages/eve/src/self-modification/git.ts` (`withBrokeredGitHubCredential`) | ~30 of 73 lines | **Delete in Phase 1.** Uses static GitHub `forwardURL`. |
| `packages/eve-self-improvement/extension/lib/hosted.ts` (`updateNetworkPolicy` wrapper) | ~45 of 202 lines | **Delete in Phase 1.** Uses static GitHub `forwardURL`. |
| `vercel-labs/v2` `agents/ink/agent/lib/github.ts` (`persist: false` workaround) | ~15 lines | **Delete in Phase 1.** Policy holds zero secrets. |
| `packages/eve-code/extension/lib/credentials.ts` (`policyQueues`, `headersBySandbox`) | ~110 of 145 lines | **Delete in Phase 2.** Replaced by static proxy routes for CLI credentials. |

### Failure states ruled out vs remaining risks

| Failure or complexity class | Today (`transform` leases) | Target (`forwardURL` + proxy + standing principal + grants) |
| --- | --- | --- |
| `/tmp` lockfile polling (250 ms), 60 s timeouts, stale-lock breaks | Present on every `git`/`gh` call | **Eliminated.** Firewall never mutates after creation. |
| Cross-extension policy clobbering (`eve-git` vs `eve-code` vs `checkout.ts`) | Present (one overwritten register) | **Eliminated.** Zero runtime `setNetworkPolicy` calls. |
| Persisted tokens leaking across stop/resume (`checkout.ts`, `eve-code`) | Present | **Eliminated.** Firewall config contains only URLs. |
| 1-hour installation token or OAuth token mid-job expiry | Breaks long-running jobs | **Eliminated.** Proxy refreshes from Connect per request. |
| Cross-principal leftover background process spending next turn's token | Exposed on shared VM | **Eliminated for standing principal** (and for Tier 1/Tier 3); **bounded to grant window** on Tier 2 shared-VM writes. |
| `steeredBy` caller identity hold bypass via `bash` | Blocked by host tool gate | **Closed** by proxy `steeredHold` flag + channel policy guard. |
| Malicious `postinstall` or prompt-injected `bash` calling GitHub | Blocked by `git__gh` argv gate | **Mitigated** by read-only repo-scoped standing tokens + grant-gated writes (remains wider than single-argv if full standing writes are granted). |
| Content-path poisoning (checking out another user's branch) | Present | **Remains.** VM isolation does not make untrusted repository code safe to run. |

### Phased rollout (GitHub proxy first, no generalized lease)

**Explicit non-goal:** Do not generalize `eve-git`'s `setNetworkPolicy` `transform` lease into a reusable multi-connector helper. Every connector added to `setNetworkPolicy` adds another writer competing for the same single register.

1. **Phase 0: Run the 4 proof checks (below).** Do not start production Eve changes until streaming proxy load, real V2 multi-principal telemetry, leftover-process/`steeredHold` behavior, and Sandbox team contracts are measured.
2. **Phase 1: GitHub static `forwardURL` + Connect egress proxy.**
   - Deploy the streaming GitHub egress proxy with OIDC verification, path `bindingId` lookup, `SandboxBinding` + `ProxyGrant` + `steeredHold` checks, and per-request Connect token resolution.
   - Update Eve's Vercel sandbox binding to attach static GitHub `forwardURL` rules at creation and maintain `steeredHold` on turn transitions.
   - Cut over `eve-git`, `channels/github/checkout.ts`, `self-modification/git.ts`, and `eve-self-improvement/hosted.ts`.
   - Delete `sandbox-lease-lock.ts` and `session-lease-group.ts`.
3. **Phase 2: Additional CLI connectors and `eve-code` cleanup.**
   - Add explicit host/method/path routes to the proxy for other CLI credentials (private npm, Vercel CLI).
   - Delete `eve-code/extension/lib/credentials.ts`'s `policyQueues`. Keep API-only connectors host-side.
4. **Phase 3: Per-user sandboxes in shared sessions (only if Check 2 justifies it).**
   - Add principal-keyed sandbox spawning seeded from clean base template snapshots + explicit git ref (never from another user's workspace snapshot).

---

## Four proof checks before implementation

Every claim above rests on static code inspection. These four checks produce empirical evidence before committing engineering time:

1. **Lock removal, added latency, streaming clone/push load, and stop/resume persistence.**
   - **Test:** Provision one persistent Vercel Sandbox with static `forwardURL` rules for `github.com` and `api.github.com` merged with `"*": []` and `GH_TOKEN=eve-proxy-managed`, pointing at a minimal streaming proxy verifying `vercel-sandbox-oidc-token` and injecting a cached Connect token. Run: (a) 20 parallel `gh api` requests, (b) a public GitHub release download + `pnpm install`, (c) a 1 GB repository clone and a >5 MB `git push`, (d) `sandbox.stop()` followed by resume and another `gh api` call, and (e) a multi-installation query across two orgs.
   - **Pass criteria:** `0` calls to `setNetworkPolicy` after creation; `20/20` parallel requests succeed with zero `401`s; public download and >5 MB push succeed; static `forwardURL` survives stop/resume with a fresh OIDC JWT; p50 and p95 per-request latency overhead (cached vs uncached) are recorded; multi-installation `/graphql` routing behavior is verified.
2. **Real multi-principal session and user-token distribution.**
   - **Test:** Query V2 session telemetry for (a) percentage of sessions with `> 1` distinct principal across turns, and (b) breakdown of GitHub commands executed with a user token versus an app token (read vs write, `gh` GraphQL vs `git`).
   - **Pass criteria:** Concrete percentages deciding whether Phase 3 (per-user sandboxes) is worth building and how much GraphQL policy coverage Phase 1 needs.
3. **Leftover-process and `steeredBy` hold repro matrix.**
   - **Test:** Turn 1 (Principal A) starts a 1-second background loop calling `api.github.com`. Run Turn 2 as Principal B, and separately steer Turn 1 from Principal B with `principal: "retain"` (including testing unsteer while a steered subprocess is still alive). Record what the loop and a steered `bash` call can access under: (a) today's `eve-git` lease, (b) shared sandbox + fixed `forwardURL`, and (c) standing-principal sandbox + `steeredHold`.
   - **Pass criteria:** Verified matrix showing (c) blocks both cross-principal leftover calls and steered-turn bypasses (and identifies the unsteer edge case) while exposing the exact gaps in (a) and unprotected (b).
4. **Four contract questions for the Vercel Sandbox team.**
   - Does the firewall unconditionally **overwrite** (never append or preserve) guest-supplied `vercel-forwarded-host`, `vercel-forwarded-path`, and `vercel-sandbox-oidc-token` headers?
   - Does `Sandbox.create({ persistent: true, networkPolicy })` persist `forwardURL` rules across `stop()`/`resume()` and mint a fresh OIDC JWT on resume?
   - Does `forwardURL` intercept only HTTP/HTTPS, and how does it behave with clients that pin TLS certificates?
   - Can a sandbox's `networkPolicy` be frozen at creation so team-level API callers cannot overwrite it mid-run, and is `sandbox_name` guaranteed in the OIDC JWT across resumes?

---

## Four decisions required before Phase 1

1. **Customer sandbox tenancy: customer Vercel team vs central platform team.**
   - *Customer team* provides platform-signed `team_id` isolation and enables reusing `api-git-credential-broker` (with its flag, project grants, legacy `github-oauth` consent wall, and curated GitHub allowlist).
   - *Central team* requires running a Connect-backed GitHub egress proxy where the host's `bindingId` store is the tenant boundary, and supports arbitrary `gh` commands and non-GitHub CLIs uniformly.
   - **Recommendation:** Decide sandbox tenancy first; if central-team hosting or general `gh` CLI support is required, build the Connect-backed GitHub proxy directly.
2. **Standing scopes and Read/Write split on the VM.**
   - Standing full-scope write or user tokens expose every `postinstall` script and prompt-injected `bash` command for the VM's entire lifetime, and GitHub user tokens cannot be repo-scoped at mint time.
   - **Recommendation:** Allow standing read-only, repository-scoped GitHub App installation tokens on the VM (starting empty on unbound chat threads and activating repos via read `ProxyGrant` rows). Keep approvals, `attribution.ts`, `gh-signed-commit`, and user-attributed API writes on Tier 1 host-side calls, and gate local `git push` behind Tier 2 URL-scoped grants (`git-receive-pack`).
3. **Egress proxy hosting and Eve SDK boundary.**
   - Vercel Functions' 4.5 MB request body cap rules out hosting large `git push` / LFS traffic on standard serverless routes inside each Eve app.
   - **Recommendation:** Run the GitHub egress proxy on a dedicated streaming service (managed by Vercel/Connect for hosted deployments) behind the provider-agnostic `SandboxEgressProvider` interface in `vercel/eve`, with a small deployable reference proxy for self-hosted Eve users.
4. **Rollout sequence: GitHub proxy first vs generalized `transform` lease.**
   - **Recommendation:** Skip generalizing the mutable `transform` lease to other connectors; keep `eve-git`'s current lease frozen while running Checks 1 through 4 and building the fixed `forwardURL` rule plus streaming GitHub proxy first.
