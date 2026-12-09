# eve Freehand Coding Agent Template

A coding agent template built on `eve` and `eve/extensions/code` that implements the minimal harness architecture from [Freehand: The Bitter Lesson Comes to Agent Harnesses](https://arxiv.org/abs/2612.02442):

- **A1 — Minimal descriptive prompt (`agent/instructions.md` + `freehandPromptMiddleware`)**: Replaces prescriptive workflows, tool-preference rules, and runtime reminders with a ~200-word runtime description while keeping `eve/extensions/code` mounted for project instructions (`AGENTS.md`/`CLAUDE.md`), sandbox tooling, and Vercel Connect auth.
- **A2 — Single self-timed `bash` primitive (`agent/tools/bash.ts`, `defaultTools: false`)**: Drops specialized file/search/web wrappers in favor of a single `bash(command, timeout_s?)` tool where the model chooses its own synchronous timeout (`1`–`86400` seconds, default `120`).
- **A3 — Self-managed context and cost meter (`agent/lib/freehand.ts`, `agent/hooks/meter.ts`)**: Exposes the active conversation history as an editable JSON file at `/tmp/freehand/transcript.json`, adopts valid model edits via `experimental.compaction` (disabling threshold auto-compaction except on context overflow), and appends a one-line per-turn meter footer (`turn`, `context`, cumulative tokens, cost, and elapsed time).

## Local development

```sh
pnpm install
pnpm dev
```

## Typecheck and build

```sh
pnpm typecheck
pnpm build
```
