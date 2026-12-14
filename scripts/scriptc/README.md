# ex: a native CLI for the eve kernel

`ex` compiles eve's TypeScript turn decisions and a small CLI host into one executable with [scriptc](https://scriptc.dev/docs/cli). It runs without Node, a JavaScript sidecar, or an eve server. It does **not** compile `createCoreSession` or replace `fx`.

## Build and verify

Run from the repository root after `pnpm install`. Use scriptc 0.5.2 on `PATH`. The commands below were tested on macOS arm64.

```sh
mkdir -p dist/scriptc
scriptc build scripts/scriptc/ex.ts --no-keep-llvm --strip --node-islands off -o dist/scriptc/ex
scriptc coverage scripts/scriptc/ex.ts --fail-on node-islands --explain-dynamic
node scripts/scriptc/smoke.mjs
dist/scriptc/ex --help
```

The smoke test starts a local HTTP server and runs `ex` with an empty `PATH`. It checks multi-turn history, a file tool round trip, access restrictions, HTTP errors, and response and request limits. No model key is required. Check the coverage report separately: `--node-islands off` alone is report-only in this release. On macOS, `otool -L dist/scriptc/ex` shows the linked libraries.

## Ask a model

Set `EX_MODEL` to the model ID. For Vercel AI Gateway, also set `AI_GATEWAY_API_KEY`. Requests can incur charges. For a local OpenAI-compatible server, set `EX_PORT` instead. Local mode posts to `http://127.0.0.1:<port>/v1/chat/completions` without the gateway key.

```sh
dist/scriptc/ex ask 'Explain TypeScript discriminated unions.'
dist/scriptc/ex ask --json --file package.json 'Read the supplied file. Which package manager does it specify?'
dist/scriptc/ex chat
```

`chat` accepts one prompt per line until EOF. History lives in memory for that process. `--json` writes one object with `output` and `requests` per answer.

`--file` grants the model access to the contents of one file for the conversation. Only grant access to text you intend to send to that model. The model cannot choose the path. `ex` accepts one `read_file` call per response, reads up to 64 KiB, and stops after eight model requests per turn. Responses are limited to 1 MiB each. There are no file writes, shell commands, or automatic workspace scans.

## What compiles

[The host](./ex.ts) passes a pending read to `decideNext` as a runnable continuation. The kernel selects the next model call or resumes the read by call ID. `decideAfterModel` decides whether to continue or finish. The compiler resolves those functions and their continuation helpers from the [same sources](../../packages/eve/src/kernel) the normal eve host uses. The local `tsconfig.json` maps `#*.js` to source for scriptc 0.5.2. No kernel code is copied.

The CLI owns HTTP, history, file access, and terminal I/O. It doesn't include the fenced actor, durable storage, the AI SDK model adapter, approvals, or subagents.

## Compare a local tool turn

Build the sibling `../fx` checkout with `zig build -Doptimize=ReleaseSafe` before running `node scripts/scriptc/compare.mjs` from this repository. The comparison uses a temporary home and workspace. The local server asks each client to read `note.txt`. The client returns the file contents and receives `read complete`. The script checks both requests and the answer before counting a sample.

It alternates the client order, discards three warmups, and reports medians for 30 processes per client. The first timestamp measures process launch through the first request reaching the server. The second includes the entire turn through process exit. `fx` streams events and runs with `--no-save`; `ex` receives JSON and has one preauthorized tool. This measures CLI overhead for a narrow task, not model latency, coding quality, or feature parity.

On macOS arm64 with scriptc 0.5.2 and Zig 0.17.1, three runs gave these ranges of medians. The machine was also compiling other code. These are local observations, not performance budgets.

| Client                          | Executable bytes |  First request |   Process exit |
| ------------------------------- | ---------------: | -------------: | -------------: |
| `ex` (eve `e09283bdab` kernel)  |        2,237,616 |   5.97–6.50 ms |   7.84–9.47 ms |
| `fx` (`ff53e879e`, ReleaseSafe) |       13,251,808 | 15.24–16.81 ms | 20.74–25.61 ms |

## Reproduce the full-session gap

The separate [probe](./probe.mjs) bundles a [full `createCoreSession` turn](./session.mjs) with an in-process streaming model. Run `pnpm --filter eve build:compiled` first if the generated dependencies are missing.

```sh
node scripts/scriptc/probe.mjs
scriptc coverage dist/scriptc/session.mjs --coverage reached --fail-on blockers --print diagnostics > dist/scriptc/diagnostics.json
```

Node prints `hello`. Coverage reports compile-time errors separately from operations deferred to runtime. Check both. An executable can still throw as soon as it reaches a deferred operation.

The probe uses the browser path because scriptc rejects a dynamic `process.getBuiltinModule(id)` during initialization. It removes JSDoc because scriptc otherwise infers a string parameter for two AI SDK functions that destructure objects (`SC1031`). It skips the inferred JavaScript type checks on the generated bundle only. The `ex` build has no such overrides.

The [full-bundle failure](https://github.com/vercel-labs/scriptc/issues/5443) reproduces with the locally patched compiler at `835cf155` and the 0.5.2 Darwin arm64 packs. The following build succeeded with 38 deferred statements. The executable exited 1 before the first model call: `TypeError: expected number at $, got undefined` during async-context detection. The expression alone correctly returned `false` on Node and scriptc, so the cause is still open.

```sh
node --max-old-space-size=8192 ../scriptc/packages/cli/dist/main.js build dist/scriptc/session.mjs --optimization dev --no-keep-llvm --node-islands off -o dist/scriptc/session
dist/scriptc/session
```

Two routes remain:

1. **Compile from TypeScript.** Resolve [custom source conditions](https://github.com/vercel-labs/scriptc/issues/5440) and [private imports with sibling declarations](https://github.com/vercel-labs/scriptc/issues/5441). Then separate the model adapter and host-only types from the runtime needed for a session. Type checking reaches `undici.Dispatcher1Wrapper` through both event publishing (`WrittenEvent`) and instrumentation (`SessionInstrumentation`). Those are type imports in core. Their modules pull in the server implementation even though the browser bundle has no external imports. Move the shared contracts into dependency-free modules rather than stubbing network policy.
2. **Compile the browser bundle.** This avoids workspace resolution but exposes unsupported JavaScript in dependencies and eve. The SHA-256 initialization loop avoids [typed array mapping over array-like objects](https://github.com/vercel-labs/scriptc/pull/5396). Subclasses of `TransformStream` and object rest with computed keys still appear in deferred diagnostics. Check each reduced case against Node, then run the compiled probe.

Prefer the first route to preserve types. The next useful milestone is the same text and tool transcript through `createCoreSession` on Node and in a native executable. Then test restart and replay before adding a persistent CLI session.
