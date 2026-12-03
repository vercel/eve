---
"eve": patch
---

Resolve AI Gateway context window metadata for Vertex AI and Bedrock provider models (including Claude on Vertex via `@ai-sdk/google-vertex/anthropic`) without requiring an explicit `modelContextWindowTokens` override.

Thanks @yeeroen for reporting this in #6155.
