---
issue: https://github.com/vercel/eve/stack/7621
status: proposed
last_updated: "2026-12-12"
---

# One actor lifecycle for embedded eve sessions

A session must make the same decisions whether a worker owns a storage lease or a World run. A worker that never saw the HTTP request must be able to finish the turn, publish its result, and reach its channel. The cost of a new turn shouldn't grow with the number of lines already published.

We can replace the **unpublished actor checkpoint** and change the proposed runtime API before [#7566](https://github.com/vercel/eve/pull/7566). Reject incompatible development records clearly instead of migrating them. This does not change deployed Workflow checkpoint compatibility, the stable client, or the requirement to persist intent before an irreversible tool effect.

```text
HTTP / channel / queue → actor mailbox → admission → runCoreStep
                              ↑                          │
                        next wake              fenced checkpoint + output intent
                                                         │
                                        ordered publication → stream / adapter
```

## Embedded authoring

`createAgent` accepts an unbranded inline definition, a server-side `loadAgent` handle, or a resolver of the root session ID. The application owns the durable mapping. Cold workers resolve from the same ID without a request or a cached routing hint. Creating an agent does not install a process-global session target. Filesystem `defineAgent` keeps its separate, exact shape.

`agent.run(message, { sessionId, deliveryId })` returns the same result shape as `delivery.result()`. Session termination is explicit. The browser entry accepts only portable agent definitions. Storage lives under `eve/experimental/agent/storage`; omit it for memory, or supply IndexedDB, a KV adapter, or Vercel World on the server.

## Who decides what

- **Kernel:** A pure admission decision says whether to start, steer, answer, queue, or ignore. Scheduling and execution use the same rule against current facts. Permission to answer is not permission to supply model input. Construct answer-only input from permitted fields, retain responder attribution, and keep approval authorization separate. Preserve [multiplayer steering](./principal-policy.md).
- **Actor driver:** One caller of `runCoreStep` owns slice execution, checkpoint projection, publication order, and waiter settlement. Apply a delivery once. Narrow upload policy by intersection; restore it, the output schema, and step accounting across wakes and clear them at turn settlement. Derive turn identity and status from the existing projection. The driver doesn't decide when the kernel is waiting.
- **Storage or World:** Enforce the fence, atomically commit a checkpoint and its recoverable output prefix, and arrange wakes. Keep CAS retries, history layout, stream seek offsets, queue holds, and deadlines local to the backend. A failed CAS may recompute a pure transition, never rerun a handler or tool. Don't model World as a generic key-value store.

## Acceptance, settlement, and recovery

An accepted delivery has a durable identity and a recovery path. Queue admission may overlap acquisition, but neither `202` nor a successful streaming response can promise acceptance prematurely. Preserve both inline NDJSON and `202` plus GET.

`delivery.settled` completes **one delivery**. It need not release the actor, which may have more work. Conversely, a released actor can still have committed lines to publish. A new send immediately after settlement must either join a live owner or acquire a new fence. No old drive may start another slice after release. An HTTP disconnect cannot cancel accepted work.

After a lost World write acknowledgment, distinguish a committed write from an uncommitted one using durable evidence. On takeover, recover unpublished lines even when the kernel is idle. A crash after commit but before stream flush must neither strand the reply nor repeat the model or tool. Test both sides of the write boundary, including a WebSocket close during background work.

The resume cursor is the **next durable sequence**, not a count of received messages. Ephemeral progress never advances it; persisted progress does. Verify immediate turn two and reconnect after a preview through the real client and fetch handler. A seek hint must not skip unverified history after takeover.

## Channel registration and dispatch

```ts
import { createAgent, createChannelHandler } from "eve/experimental/agent";
import { vercel } from "eve/experimental/agent/storage";

const agent = createAgent(definition, {
  storage: vercel(),
  channels: { slack: slackChannel(options) },
});
const handler = createChannelHandler(agent, "slack");
```

HTTP and queue workers load the same registry. Persist the key, not executable code. A missing binding must not silently select another adapter, principal, or memory store. A history-only seed exists before the first event and doesn't invent a turn.

Carry private channel metadata with the pending delivery. Only the delivery named by `turn.started` establishes the reply owner. Steering and approval responses do not replace it. Validate bounds before acceptance; don't duplicate an adapter snapshot into two records or expose auth attributes on the client stream.

The fenced owner dispatches ordered publications, not a request-local consumer rebuilding history. Keep [blocking handlers and bounded `waitUntil` drains](./channel-wait-until.md). Persist state and dispatch progress under the same fence before retiring the binding. A late task cannot overwrite newer state, even within the same turn. Reuse committed line identity for retries. An external service can see a retry if the worker dies after posting but before recording success; exactly-once effects require destination idempotency. Sessions without channels pay no channel I/O.

## Browser isolation

Pass session and host dependencies explicitly through framework code. Without native async context, serialize context-dependent authored work, including arbitrary model producers and middleware. Overlap only transport known by construction to be context-independent. Neither a string model ID nor `iterator.next()` proves that. Preserve priority, cancellation, and error handling. A two-session barrier must show both transport overlap and isolation inside the producer, harness, and tool, including after an `await`.

## Performance contract

Compare each change to its parent and the full stack to `main`, with identical models, payloads, and strict pre- and post-tool checkpoints. Measure from acceptance through the next send, including deferred work. Report cold and warm p50/p95 separately; count total operations, serialized round trips, bytes, and queue requests. Use deterministic operation budgets in CI, not elapsed-time thresholds.

| Path                         | Evidence required                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plain turn and one-tool turn | Time to first token, completion, model-to-model gap, and storage rounds. No extra acquisition read on the uncontended path or alarm refresh per retained slice.                      |
| Long World session           | Verified seek avoids replay from zero on the warm path; recover safely with a missing or stale hint.                                                                                 |
| Recovery and channels        | Faults before and after commit, cold approval and wake, reset, and overlapping sends on fenced storage and World. No lost admissions, duplicated committed facts, or state rollback. |
| Browser                      | Concurrent sessions and subagents overlap eligible waits without state or usage crossing sessions. Check native throughput and browser bundle size too.                              |

For calibration, the local scripted one-tool probe at [#7707](https://github.com/vercel/eve/pull/7707) used 24 equal-cost storage rounds with the default spill wrapper versus 13 without a tool. The preliminary alarm and acquisition changes reduced those to 19 and 11. These are simulated dependency depths, **not Postgres timings**. Confirm gains on deployed Postgres and World before claiming latency wins. Compare weaker idempotent-tool modes separately.
