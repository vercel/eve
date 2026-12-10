---
"eve": patch
---

Split the monolithic Slack channel module into focused `types`, `webhook`, and `dispatch` modules, drain `channels/` root helpers into `channel/`, and deduplicate shared adapter utilities.
