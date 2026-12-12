---
"eve": minor
---

Add `eve/channels/resend` and `eve add channel/resend`, so an agent can hold threaded email conversations through Resend.

Each email thread is one session, and replies go back in the same thread as plain text. The channel handles only email sent to `fromAddress`, requires a DMARC `pass` by default, and accepts webhooks forwarded by Vercel Connect, or verifies Resend's own signatures with `webhookSecret` or `RESEND_WEBHOOK_SECRET`.

The guided setup checks the API key and sending domain, then either creates a Vercel Connect connector that registers the `email.received` webhook for you, or writes portable credentials.
