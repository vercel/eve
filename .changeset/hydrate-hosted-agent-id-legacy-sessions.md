---
"eve": patch
---

Allow new channel event subscriptions and resubscriptions on active pre-1.28 sessions after upgrading workspace and custom-prefix deployments onto `eve` 1.28+.

When a pre-1.28 session whose persisted bundle source lacks an `agentId` resumes on an upgraded hosted build, the runtime now hydrates the deployment's derived hosted agent ID (and legacy agent names for `ctx.to()` fallback) so newly created subscriptions scope to the same keys incoming channel events emit to. This hydration can be removed alongside `pre-1-28-hosted-agent/` once all pre-1.28 Workflow sessions have ended or expired.
