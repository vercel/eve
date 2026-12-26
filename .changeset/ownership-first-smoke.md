---
"@eve/self-improvement": minor
---

Verify named agents and applications that must record session ownership before the first message.

Set `verification.smoke.agent` to the mounted agent name and `verification.smoke.createSessionFirst` to `true` for separate creation and sending. Both options are independent. The verifier supplies the verified destination to `verification.authHeaders` and checks tool execution in the smoke delivery's own turn. Return a nonempty `Authorization`, `Cookie` or `X-API-Key` header.
