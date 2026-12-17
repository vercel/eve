---
issue: https://github.com/vercel-labs/scriptc/issues/5443
status: proposed
last_updated: "2026-12-12"
---

# Compile an embedded eve session to a native CLI

**Decision:** Target the existing `createCoreSession` contract from TypeScript. Keep the browser bundle as a diagnostic and the small `ex` binary as a performance baseline. Neither is a substitute for running the real session. Start by measuring and cutting the server dependencies that reach the type checker. Do not replace Zod across eve.

The first milestone is a native macOS arm64 process that imports the private `@eve/core` entry, sends a message through a scripted model, prints `hello`, and exits 0 without Node. The second is a complete tool turn. Only then should `ex` switch from its own loop to the session API. This extends the [local host and core design](./localization-seams-and-eve-core.md), not the public `eve` CLI or its deployment model.

## The contract we want to keep

A host supplies a model, tools, and storage. It owns terminal I/O, credentials, and the resources a tool may access. It does not choose the next session transition. The same application code should work in Node and in a compiled executable. This example uses the existing private API; `model` and `readFileTool` are host inputs.

```ts
import { createCoreSession, memory } from "@eve/core";

const session = createCoreSession({
  agent: { model, modelContextWindowTokens: 128_000, tools: { read_file: readFileTool } },
  storage: memory(),
});
try {
  const result = await session.send("Read the supplied note.");
  console.log(result.settledTurn?.output);
} finally {
  session.close();
}
```

```text
ex: argv, terminal, file grants, model transport
                    │ send / answer / wake / cancel
                    ▼
createCoreSession → fenced actor ←→ SessionStorage (versioned compare-and-swap)
                    │ runCoreStep
                    ▼
              driveKernel ←→ pure decisions
                    │
           model attempts and tool execution
                    │
         committed facts and streamed progress → ex
```

Keep the [actor](../packages/eve/src/hosts/fenced/fenced-actor.ts) responsible for claims, checkpoints, and publishing committed state. Keep `decideNext`, `decideAfterModel`, and `sessionWait` authoritative. No compiler-specific branch in the kernel, second event log, or host callback that can advance a turn. Do not weaken responder authorization, session limits, or outbound destination checks to make a build pass.

## What the experiment established

The experiment used eve `e09283bdab`, a local CLI prototype named `ex`, and a portable SHA-256 initializer. [The full-session reproduction](https://github.com/vercel-labs/scriptc/issues/5443) includes the initializer, scripted model, and build commands. The CLI prototype is not part of this proposal.

- **Kernel CLI:** scriptc 0.5.2 compiled all 176 statements, seven using dynamic values, with no Node islands. The 2,237,616-byte executable completed local tool and chat turns with an empty `PATH`. The CLI still builds snapshots and owns history.
- **[Direct TypeScript import](../packages/eve-core/src/index.ts):** the original resolver fixes cleared eight `SC1010` sites. The next check exposed 90 `SC1090` sites in generated JavaScript and four `SC0001` diagnostics. Remeasure on each revision; these counts are not a target.
- **Bundled session:** Node printed `hello`. Patched scriptc `835cf155` linked an executable with 38 deferred statements. It exited 1 before calling the model: `expected number at $, got undefined` during async-context detection. A deferred statement is a possible failure, not proof it ran.

The bundle uses browser globals, removes JSDoc, and suppresses type checking on generated JavaScript. Those choices bypass separate failures in dynamic Node builtin lookup and inferred AI SDK parameter types. They are not acceptable defaults for the TypeScript target. The portable SHA-256 word loop is a narrower exception: the previous initializer reproduced `SC2020` in isolation and the replacement produced the same digest as Node. Track [scriptc's typed-array work](https://github.com/vercel-labs/scriptc/pull/5396) separately.

### What we need from scriptc

- [#5444: custom conditions](https://github.com/vercel-labs/scriptc/pull/5444). `customConditions: ["eve-source"]` must select source even when a built fallback exists. A subsequent project without the condition must select its own default.
- [#5445: private imports in local packages](https://github.com/vercel-labs/scriptc/pull/5445). A nested package's `#compiled/*` import must run the named JS beside its `.d.ts`. Type-only imports must not load JS. Test both fixes together without the prototype's `paths` mapping.
- [#5443: full-bundle initialization](https://github.com/vercel-labs/scriptc/issues/5443). The input failing at [async-context detection](../packages/eve/src/context/container.ts) must reach the scripted model. The expression alone returned `false` correctly. Reduce the bundle while preserving the failure rather than hardcoding the answer.

The first two PRs target `canary` and are independent of the third issue. Their reduced examples ran individually and together with the source-built sanitized runtime. Pin the compiler commit, LLVM helper, runtime pack, Node version, platform, and optimization mode in each report. The 0.5.2 Darwin pack could not link canary's `_scr_console_log_str`. A mismatched runtime is not evidence of an eve regression.

## Work that can start now

### 1. Establish a typed reference turn

Use the [scripted model and session from the reproduction](https://github.com/vercel-labs/scriptc/issues/5443) as the behavioral reference. Give the source probe its own TypeScript entry and config extending [the core config](../packages/eve-core/tsconfig.json). Import the actual workspace source, not `dist`, the CLI's alias map, a generated stub, or a test helper that brings in the whole server. Keep the browser probe independent so it can still reproduce #5443.

Run the same scenario under Node, through the browser bundle, and through scriptc. Record the first failing phase separately: resolution, type checking, compilation, linking, module initialization, model invocation, tool execution, or settlement. Capture the build diagnostics and process exit status. A missing result, deferred exception, or process that exits before the awaited turn finishes fails the probe.

**Exit:** Node and the browser reference agree on one model call, one completed turn, and `hello`. The direct build has a reproducible report even while native execution is blocked. Keep compiler failures outside mandatory eve CI until the toolchain is pinned and the probe passes.

### 2. Remove server implementations from the type graph

`pnpm guard:eve-core` reported 244 bundled files and zero banned type edges. A separate TypeScript `--listFilesOnly` run rooted at `packages/eve-core/src/index.ts` included 842 files under `packages/eve/src/`. For that measurement, extend the core config with `"include": []` and `"files": ["src/index.ts"]` beside it to exclude the SQLite entry. These counts measure different graphs. The guard permits some type edges; the checker follows their dependencies. Track both graphs, including the path that pulled each unwanted package in.

Start with two observed paths to `execution/public-destination.ts`, where scriptc's `undici` shim lacks `Dispatcher1Wrapper`:

- [The harness stack](../packages/eve/src/definitions/harness/stack.ts) imports `WrittenEvent` through the event publisher barrel. Move the event, position, progress, and view contract to a core-owned type module. Let the publisher re-export it for existing callers. Core should not have to check forwarding, callbacks, or Workflow to name an event.
- [Harness types](../packages/eve/src/harness/types.ts) import `SessionInstrumentation` and `InstrumentationStepScope` from [the runtime](../packages/eve/src/instrumentation/runtime.ts), which registers the host and reaches attachment fetching. Define the minimum contracts consumed by core alongside the core step types. Adapt the implementation on the server side. Moving an `Omit` or `typeof` that still names a server implementation does not remove the edge.

Rerun the graph measurement after each cut. Find any remaining paths before declaring `undici` gone. Check the `protocol/baggage.ts` optional assignment diagnostic against the real `noUncheckedIndexedAccess` setting before editing that code. Do not edit generated vendor output or raise the guard baseline.

**Exit:** The source-only checker no longer traverses publisher or instrumentation implementations through these contracts. Remove obsolete type allowances when their last caller moves. The existing host, public declarations, and browser bundle must still pass. A smaller graph alone is not a correctness test.

### 3. Separate schema costs from model costs

The local session bundle contained both `#compiled/zod/index.js` and npm Zod modules imported by `ai`, `@ai-sdk/provider-utils`, and `@ai-sdk/gateway`. The first observed native crash was not in Zod. A broad schema rewrite would leave the SDK path intact.

Compare four otherwise identical source probes: text with `defaultTools: false`, text with defaults, a plain JSON Schema tool, and the equivalent Zod tool. For each, record which modules contribute code, the first executed failure, validation results, and executable size. Turning off defaults alone cannot remove [the top-level built-in schemas](../packages/eve/src/embed/core-agent.ts). Distinguish a module loaded for types from one evaluated at startup.

**Built-in tools.** Start with `sleep`. Try the existing `ToolSchema` and `defineJsonSchema` support. Compare the advertised schema and actual argument received by the executor, especially positive seconds and unknown keys. Only then consider `ask_question` (two or three options when supplied), `agent` (target enum), `task_wait`, and `task_cancel`. Keep one definition per tool.

**Authored tools.** Keep Standard Schema validation and input/output JSON Schema emission at [the schema boundary](../packages/eve/src/tools/schema.ts). Preserve Zod 4 and other existing authoring choices. The legacy Zod 3 loader stays Node-specific. Test transforms, defaults, rejection, and error paths. Serializing a schema alone cannot preserve a custom transform.

**Wire contracts.** Inspect [strict answers](../packages/eve/src/shared/input.ts), [data events](../packages/eve/src/protocol/session-events/families/data.ts), and [tool outputs](../packages/eve/src/execution/tool-port/tool-model-output.ts) separately. Split runtime helpers from unused schema construction where the graph proves it helps. Keep strict answer keys, event size and JSON rules, discriminated output shapes, and file handling. Do not implement a second wire format.

Plain JSON Schema is not automatically equivalent to Zod. [The current validator](../packages/eve/src/tools/json-schema-validator.ts) applies defaults and can warn and pass values through for unsupported schemas. Reject that substitution for a built-in if it changes its behavior. If both schema probes fail before validation at the same SDK call, stop changing schemas and isolate the model path instead.

### 4. Isolate the model adapter only if the compiler needs it

Passing a custom `LanguageModel` does not remove `streamText`. [The model attempt](../packages/eve/src/execution/model-port/call/run.ts) still calls the AI SDK, and other modules import gateway helpers, schema conversion, and tool utilities. First try the real path on the pinned compiler. Distinguish an unused stream subclass in a deferred diagnostic from a failure in a model call.

If the SDK remains a blocker, test a **private, statically selected adapter** for a single model attempt. An eve-owned request carries messages, tool descriptions and input schemas, settings, and cancellation. The adapter returns ordered text deltas, tool calls, finish reasons, usage, and errors. The normal adapter translates to and from the AI SDK. The native experiment starts with a scripted adapter; add HTTP only after transcript parity. Keep the imports separate so choosing the scripted adapter actually excludes the SDK implementation. A runtime flag beside eager SDK imports cannot do that.

Core still owns attempt policy, validation, tool dispatch, approvals, usage limits, and settlement. No adapter receives `StepRuntime`, a store, or a way to advance the kernel. Preserve the existing author-facing model API; a new public provider contract would need a separate proposal. Drop the experimental adapter if the real SDK path works and the alternative has no measured benefit.

**Exit:** The same request produces the same ordered response and usage under both adapters, including cancellation, invalid tool arguments, and provider failure. No implicit retries or duplicate tool execution. A real model turn must not quietly fall back to a scripted one.

## Native acceptance gates

Run these in order when a candidate compiler and matching runtime are available. For each gate, compare a Node reference with the **executed** native binary. Use deterministic inputs, a controlled clock, and stable call IDs. Normalize generated IDs by first occurrence and preserve references, event order, and commit boundaries. Compare user-visible results and stored facts, not incidental chunking or log text.

1. **Initialization and isolation.** The typed entry prints `hello` and exits 0 with no Node executable on `PATH`. Overlapping sessions retain their own context across awaits and clean up after cancellation. Respect the fallback's serialization or explicit rejection of unsupported concurrency.
2. **Tools and history.** Replay the [browser integration case](../packages/eve/src/embed/core-browser-bundle.integration.test.ts): invalid quantity, valid quantity `5`, then `bundled-ok`. Only the valid call executes, exactly once. Check call IDs, arguments, results, and a follow-up that sees the committed exchange.
3. **Waiting and policy.** A question parks the session. The authorized answer resumes it once. A denied approval or unauthorized response cannot execute a tool. A usage limit still applies with default layers disabled.
4. **Recovery.** Reopen the same session ID with shared versioned storage. Reproduce the [committed step before sleep](../packages/eve/src/embed/core-session.test.ts) and stale-owner cases. The successor must not repeat a committed step. The old owner cannot publish, and replay cannot change the committed prefix.
5. **CLI cutover.** `ex ask` and `ex chat` call `session.send` and consume session output. Keep file grants and request bounds. Delete the CLI's hand-built snapshots, turn loop, and duplicate history. Rerun the local server tests without a kernel-only fallback.

For a release candidate, check scriptc coverage for Node islands, inspect linked libraries, and exercise every supported path with deferred diagnostics enabled. A reported dynamic value is not a Node fallback. An executed deferred exception is a failure. Keep unsupported paths explicit; do not advertise persistence until the same crash test passes across processes with a durable [storage implementation](../packages/eve/src/hosts/fenced/storage.ts).

## How to run the investigation

From the repository root with workspace dependencies and generated dependencies installed:

```sh
pnpm guard:eve-core
pnpm guard:invariants
pnpm --filter eve typecheck
pnpm --filter eve exec vitest run --config vitest.integration.config.ts src/embed/core-browser-bundle.integration.test.ts -t 'bundles with zero external imports'
```

Run the [full-bundle reproduction](https://github.com/vercel-labs/scriptc/issues/5443) separately on its pinned revision. For the proposed typed probe, record `tsc --listFilesOnly`, `scriptc coverage --coverage reached --print diagnostics`, the build exit, and the executable exit independently. Save the smallest failing program with the pinned compiler revision. If valid TypeScript differs from Node in isolation, report it upstream before adding an eve workaround.

After the CLI cutover, compare the full session with the kernel-only control and a fresh `fx` build. Use a local model server that requests a read of `note.txt` and returns a fixed answer on the second request. Verify the file contents and final answer before counting each sample. Report executable bytes, first-request latency, time to exit, peak memory, tool count, and persistence policy. Compare equivalent streaming and storage settings before claiming a general speed advantage. The original medians describe a smaller client; they are not a launch budget.

**First reviewable eve change:** a typed reference turn and a repeatable source graph report, followed by the `WrittenEvent` boundary cut. Neither depends on a compiler release. Reassess the next change from the first remaining failure. Keep the `ex` prototype experimental if full-session parity requires a second runtime or weaker validation.
