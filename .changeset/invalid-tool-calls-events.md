---
"eve": patch
---

Record tool calls the AI SDK rejects, such as calls to an unknown tool or with input that fails the tool's schema, as `call.requested` with an `inputError` followed by a failed `call.settled`, instead of leaving them out of the session stream.

The recorded error carries the validation issues' paths and messages, capped at 500 characters, and never the model's raw input. Thanks @iroiro147 for the original implementation in #665, @0thernet for reporting this in #542, and @brodieacc for the reproduction and redaction guidance.
