---
"eve": minor
---

Add an optional `providerOptions` map (`providerOptions.exa`) to `webSearch()` from `eve/tools/web_search` so agents using `provider: "exa"` or `fallback: "exa"` can configure AI Gateway Exa Search options (`contents`, `numResults`, `type`, `category`, `userLocation`, domain filters, and published date filters) instead of fixed defaults.
