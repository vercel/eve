---
"eve": patch
---

Support named and namespace imports from external CommonJS packages (such as `lodash`) whose exports Node cannot statically analyze when evaluating authored modules during `eve build` and `eve dev`.

Thanks @mmahalwy for reporting this in #6143.
