---
"eve": patch
---

Stop starting new model calls in a batched Workflow step (`experimental.workflow.modelCallsPerStep > 1`) once the step has run for 75 seconds, so slow calls checkpoint instead of running the step past the function duration limit.
