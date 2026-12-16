---
"eve": minor
---

Serve and read a session's event stream from your own route.

`sessionStreamResponse(request, session)` from `eve/channels/eve` returns the same resumable NDJSON response as eve's `/stream` route, so a channel can serve it at a custom path after its own access checks. `followSessionStream` from `eve/client` reads it from any URL with your headers and yields typed events with a resume cursor. It reconnects from the last cursor, throws a `ClientError` at once for statuses such as 401 and 403, and throws after `reconnect.maxAttempts` failed or empty connections.
