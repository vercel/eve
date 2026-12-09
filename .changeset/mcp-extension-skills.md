---
"eve": patch
---

Serve extension-namespaced skills over `mcpChannel({ skills: true })` under hyphen-separated SEP-2640 names, and report invalid skill names or name conflicts directly in warnings instead of blaming `SKILL.md` frontmatter.

Thanks @mrud for reporting this in #7037.
