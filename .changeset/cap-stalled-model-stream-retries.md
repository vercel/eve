---
"eve": patch
---

Lower default model stream timeouts to 4 minutes for the first chunk and 6 minutes between chunks, and cap `ModelStreamStalledError` retries at 2 attempts so stalled streams settle within an 800-second serverless function budget.

Thanks @xiaok, @zackleman, and @Syed-Ahmed02 for the reports and analysis in #5896.
