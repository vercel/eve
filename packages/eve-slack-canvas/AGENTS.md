# @eve/slack-canvas

This private package is the source of an extension that adds guidance from a trusted Slack canvas to an eve agent. It resolves a canvas by ID from the channel a turn arrives in and contributes the extracted text as instructions.

Before writing code, read the installed eve package docs for extensions, channels, instructions, and sessions as applicable.

## Boundaries

- Load a canvas only when Slack reports it shared in the mapped channel: public canvases on public channels, and privately shared canvases only when Slack confirms the channel is private and the session is `private`. Never widen that rule to a per-user Slack file ACL check.
- Never follow links or download embedded files. Keep the extraction bounded and put the limit in one place.
- Read the bot token from the environment variable each workspace names; never persist a token or put it in model-authored text.
- Treat canvas text as untrusted instruction input, not as a tool permission or approval gate.
- Keep shared implementation under `extension/lib/`; filesystem paths define contribution names.

## Build and test

Run `pnpm --filter @eve/slack-canvas typecheck`, `build`, and `test`. The tests need eve built.
