---
"eve": patch
---

Lower the default first-chunk model timeout to 4 minutes and cap `ModelStreamStalledError` retries at 2 attempts so stalled model streams fail or recover within an 800-second serverless function budget.

Thanks @xiaok, @zackleman, and @Syed-Ahmed02 for the reports and analysis in #5896.
