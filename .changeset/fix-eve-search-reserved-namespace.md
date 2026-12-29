---
"eve": patch
---

Return a dedicated error when `eve__search` queries start with a reserved `eve__` built-in tool name, noting that `eve__*` names are not searchable catalog entries and pointing to direct calls or plain-word searches for any remaining terms.
