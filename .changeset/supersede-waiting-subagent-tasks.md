---
"eve": patch
---

Stop subagent tasks that are waiting on an unanswered approval, question, sign-in, or budget prompt when the turn's person sends a non-matching follow-up message, withdrawing the prompt (`superseded-by-message`) so the parent turn can settle, hand off across deployments, and expire normally.
