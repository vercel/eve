---
"eve": minor
---

Export `callGitHubApi` and its `GitHubApiRequest` input type from `eve/channels/github`, so tools, schedules, and routes can call the GitHub REST API with the channel's installation-token auth outside a channel handler.

Thanks @iroiro147 for the original implementation in #621, and @natemcgrady and @nicholasio for the request in #351.
