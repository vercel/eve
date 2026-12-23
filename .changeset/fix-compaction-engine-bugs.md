---
"eve": patch
---

Fix built-in text compaction to preserve the current turn verbatim when it fits under the threshold, recover from oversized previous checkpoints with next-turn headroom, keep the recent tail on manual compaction and all trailing unanswered user messages on forced compaction, fix low-threshold target budgeting, reject truncated summaries, and extend dense token estimation to user messages.
