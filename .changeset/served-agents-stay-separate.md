---
"eve": patch
---

Keep the agents one deployment serves apart.

A session now belongs to the agent that started it, so a request that selects another agent cannot read, message or end it, and channel continuation tokens are scoped per served agent. The selected agent's own CORS policy is applied to its channel responses and preflights, and `/eve/v1/info` describes the selected agent instead of the deployment's own.

A source can set `agentId` to name the agent it runs, so sessions and threads keep belonging to it when its files are republished under a new `materializationRef`. Child sessions carry the same agent as their parent.
