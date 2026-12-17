---
"@eve/board": minor
---

Add an `omitReply` option to the board channel and extension configuration, so an agent that replies through board tools no longer has its final message posted to the thread.

With `omitReply` set to `true`, replies go out only through the board `reply` tool, or the agent ends its turn with `no_reply`. Typing updates, approval cards and failure notices still post. The wake-up prompt, the board instructions, the collaborate skill and the `reply` tool description now say whether the final message is posted, so an agent that must reply itself is no longer told its final message is posted. The default stays `false`. The peer range moves to `eve >=1.19.0`, the first release where `surfaceEvents` takes `omitReply`.
