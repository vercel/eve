---
"eve": patch
---

Harden built-in text compaction to preserve the current turn verbatim when it fits under the threshold, keep checkpoints self-contained with verbatim user rules, bound oversized transcripts and previous checkpoints with next-turn headroom, keep the recent tail on manual compaction and all trailing unanswered user messages on forced compaction, fix low-threshold target budgeting, mark denied tools as errored without re-run advice, reject truncated summaries, and extend dense token estimation to user messages.
