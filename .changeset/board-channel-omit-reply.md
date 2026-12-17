---
"@eve/board": minor
---

Add an `omitReply` option to the board channel and extension configuration. Set it to `true` and the agent's final message is no longer posted to the thread; replies go out only through the board `reply` tool, or the agent ends its turn with `no_reply`. Typing updates, approval cards and failure notices still post. The prompt eve gives the agent on each wake-up and the board instructions now match, so an agent that posts its own replies is no longer told that its final message is posted. The default stays `false`. The peer range moves to `eve >=1.19.0`, the first release where `surfaceEvents` takes `omitReply`.
