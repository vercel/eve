---
"eve": patch
---

Apply nested blockquote and list indentation prefixes in a single top-down pass inside `convertHtmlToMarkdown`, eliminating repeated multi-megabyte line splits on deeply nested HTML.
