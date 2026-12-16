---
"eve": minor
---

Share the live turn status that Slack shows while an agent works.

`LiveTurnStatus` turns streamed reasoning and reply text into a one-line status: "Thinking..." when a turn starts, the latest reasoning heading or sentence (held at least 3 seconds apart), and "Writing a reply..." once 280 characters of reply have streamed. Slack behaves as before, and other channels can import it from the internal channels entry.
