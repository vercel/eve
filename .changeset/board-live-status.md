---
"@eve/board": minor
---

Show the agent's live status under the board composer while a turn runs. The thread shows "Thinking..." when a turn starts, the latest reasoning heading or sentence, the label of the tool being called (none for hidden tools), and "Writing a reply..." once 280 characters of reply have streamed. The board keeps the status for 60 seconds, eve renews it on any event after 30 quiet seconds (and every 30 seconds while a tool runs without emitting anything), a tool's own progress label replaces the status, and it clears within a second when the turn ends. The peer range moves to `eve >=1.17.0`, the first release with the shared reducer.
