---
"eve": patch
---

Keep the session usage limit, the output-token cap, and durable sleeps correct when a number is `NaN`, infinite, or negative.

A provider that reported a `NaN`, infinite, or negative token count or cost could lower or blank the usage ledger, so `limits.sessionUsage` stopped firing; eve now counts such a reading as unreported and treats a ledger it cannot read as over the limit. The same reading no longer triggers a compaction or sends a `NaN` output-token cap, `ctx.sleep()` in a durable tool rejects a non-finite duration instead of arming an alarm that is always due, and a continuation whose wake time is `NaN` resumes instead of waiting forever.
