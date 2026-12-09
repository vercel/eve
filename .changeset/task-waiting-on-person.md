---
"eve": patch
---

The parent model now sees a task paused on a person's approval, question, sign-in or session-limit prompt as `waiting_on_person` in the `[Tasks]` note and in `eve__task_wait` results, and an interrupted wait no longer tells it to keep such a task.
