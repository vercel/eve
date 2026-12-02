---
"eve": patch
---

Skip inlining PDF attachments for OpenAI-compatible and Ollama models, falling back to the sandbox file path label instead of sending file parts those providers reject.

Thanks @ryanntannn for reporting this in #6268.
