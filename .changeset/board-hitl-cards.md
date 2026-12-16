---
"@eve/board": minor
---

Post approvals, questions, and sign-ins as `eve-interaction@1` cards in Board threads, and answer them from a click.

A click posts an `eve-interaction-answer@1` reply that settles the request as the person who clicked, and the card edits in place once it settles. Sign-in links go only to a private channel set with `privateChannelFor`, never into a shared thread. Import the schemas and helpers from `@eve/board/hitl`. A board that hasn't registered the schemas gets the same prompt as plain text. Without the schemas, concurrent prompts show one at a time so a typed reply answers the one in view, and a Board-only answer never appears in a card that syncs to another platform. A prompt too long for a card goes as full plain text, never clipped.
