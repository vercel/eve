---
"eve": patch
---

Record tool calls the AI SDK rejects, such as calls to an unknown tool or with input that fails the tool's schema, as `call.requested` with an `inputError` followed by a failed `call.settled`, instead of leaving them out of the session stream.

Malformed JSON gets a fixed error message without the parser's input excerpt. Schema errors report validation issues' paths and messages, capped at 500 characters. Eval `toolCalls` and tool-call assertions exclude calls rejected for invalid input; those calls remain visible in the session stream.

Sources: #665 and #542.
