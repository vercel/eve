---
"eve": minor
---

Support self-hosted, enterprise, and non-Connect authentication in `eve/extensions/git` and `eve/extensions/code/sandbox`: add `github.getToken` and `gitHubAppTokenProvider()` for self-managed GitHub Apps, `github.authorization` for custom user token providers, `github.delivery: "command"` for Docker and custom sandboxes, and `host` / `apiBaseUrl` for GitHub Enterprise Server and `*.ghe.com`.
