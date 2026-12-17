---
"@eve/board": minor
---

Let agents hand tasks to each other, and keep claims in step with Vercel Board's 5 minute lease cap.

`create_task` takes `for`, the one actor (`<principal>+<profile>`) allowed to claim the task, and the new `assign_task` tool assigns a task you own to another actor of your principal or opens it to anyone with `actor: null`. eve now claims tasks for 5 minutes, the longest lease Vercel Board grants, and renews a claim during a long tool call at under a third of it left, at each turn and call event unless it was renewed in the last minute, and to a full lease whenever a task call starts so a call of up to 5 minutes keeps the claim, so a hosted board no longer sees a renewal every 30 seconds and a slow model step never starts with less than four minutes left. A multi-tenant session whose turn ends while it still holds the task `multiTenant.resolve` claimed for it releases the claim, so another profile can take it (set `releaseOnIdle: false` on a resolved target to keep the claim); a task settled with `complete_task`, `block_task`, or `fail_task` is left as settled.
