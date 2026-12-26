---
"eve": minor
---

Add self-hosted and enterprise GitHub support to `githubChannel`: `checkout: { delivery: "command" } | false` for non-firewall sandboxes such as Docker, `api.webBaseUrl` for GitHub Enterprise Server and `*.ghe.com` checkouts, and `{ owner, repo }` repository arguments for function-valued `credentials.installationToken`.
