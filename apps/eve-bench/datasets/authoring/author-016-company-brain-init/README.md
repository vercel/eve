# author-016: does the agent start from `eve init`?

Screening a behavior-graded company brain task (author-015, in progress) found that agents which scaffold with `eve init` get eve's `AGENTS.md` and its authoring guidance, including "implement the smallest complete behavior the user requested" and a pointer to the bundled docs. Agents that hand-write the project never see either. In screening, those agents over-built and ran out of time.

This task gives the same prompt, stops the agent after five minutes, and passes when the agent ran `eve init`. It accepts both forms of evidence:

- the bundled `eve` wrapper logs each invocation to `$EVE_AUTHORING_EVAL_DIRECTORY`;
- a project scaffolded through `npx eve` or `npm exec` still has eve's `AGENTS.md` next to an `eve build` script.

`eve init --help` doesn't count. Use it to hill-climb how discoverable `eve init` is from the docs, CLI and package. Five minutes is generous: in screening, the agents that scaffolded did it within their first few tool calls.

It lives in `datasets/authoring-diagnostics.json`, not `authoring.json`, because it measures how agents find eve rather than model quality. The benchmark workflow never runs or publishes it:

```sh
pnpm --filter @eve-internal/eve-bench bench jobs start --harness eve --agent ../bench-agent \
  --model anthropic/claude-opus-5.5 --dataset authoring-diagnostics --attempts 3
```
