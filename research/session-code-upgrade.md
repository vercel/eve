---
issue: https://github.com/vercel/eve/issues/4603
status: proposed
last_updated: "2026-12-28"
---

# Harness-governed session code upgrades

Existing sessions should converge onto newly deployed agent code without adding cold-start latency to incoming user messages, even on apps deploying 100+ times per day.

This design solves **code upgrades only**. It has zero coupling to compaction, prompt-length rotation, or session lifetime, introduces **no checkpoint format or migration system**, and bridges today's pinned `"use workflow"` host (`workflowEntry`) cleanly to our long-term convergence onto unpinned `WorldActor` sessions ([#8394](https://github.com/vercel/eve/issues/8394)).

## Core principle: serve first, upgrade while idle

It is **not** a requirement that the first message after a deployment execute on the newest code.

1. **Observe passively.** External ingress stamps the serving revision onto deliveries from env (0 extra RPCs). Tool-originated `ctx.to()` sends are not stamped.
2. **Serve immediately.** Incoming messages always run on the current owner — **0 ms** added to time to first token.
3. **Decide once per settled turn.** When `observedRevision !== currentRevision`, the final turn step evaluates `harness.codeUpgrade` (0 extra Workflow steps) and stores `upgradeAt` in session state.
4. **Upgrade while idle.** When the session is idle (`sessionWait().kind === "idle"`), has an empty inbox, and `upgradeAt` elapses uncontested, the host executes one `port.upgrade(targetRevision)` call. Any message arriving before `upgradeAt` cancels the timer and runs immediately on the current owner.

```text
Ingress (D_new) ──[observedRevision]──▶ Current Owner (D_old)
                                              │
                                    runs turn immediately (0 ms)
                                              │
                                   final turn step runs harness.codeUpgrade
                                              │  stores { observedRevision, upgradeAt }
                                              ▼
                                 idle: race(inbox.whenPending(), until(upgradeAt))
                                       ├─ message arrives ──▶ serve on D_old (0 ms)
                                       └─ timer elapses   ──▶ port.upgrade(target)
```

## Layer boundaries

| Layer         | Home                                                                                                          | Owns                                                                                                                                                                                                                           | Boundary                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Kernel**    | `kernel/upgrade.ts`, `kernel/wait.ts`, `kernel/session-state.ts`                                              | Pure, sync `canUpgradeSession(wait, hasWorkingTasks)` (`sessionWait().kind === "idle"` and no working workflow tasks) and minimal state (`observedRevision`, `lastUpgradedAt`, `upgradeAt`).                                   | Zero I/O, zero `async`, zero host knowledge. `currentRevision` lives on the host port, not duplicated in state.    |
| **Harness**   | `shared/harness-definition.ts`, `execution/core/code-upgrade-harness.ts`, `execution/core/default-harness.ts` | Policy stage `codeUpgrade` + `createCodeUpgradeHarness` / `defaultCodeUpgradeHarness` mounted in `defaultCoreHarness`, plus observer-only telemetry via `on`.                                                                  | Policy only; never does transfer I/O. Removable via `harness: false` or `{ replace }` while safety stays below it. |
| **Execution** | `execution/session/{turn-step,program}.ts`, `execution/core/core-step.ts`                                     | Records `observedRevision`, evaluates `harness.codeUpgrade` at turn settlement, waits in `program.ts`'s `whileWaiting` slot (same pattern as `stopSandboxOnceIdle`) or actor `idleWakeAt()`, and calls `port.upgrade(target)`. | No host transfer logic in `@eve/core`.                                                                             |
| **HostPort**  | `CodeUpgradePort` (`context/core-host.ts` / `SessionHost`) + `hosts/{local,fenced,world,workflow}/`           | Revision identity and host-native upgrade mechanics.                                                                                                                                                                           | No debounce/cooldown policy; never drives core transitions.                                                        |

## Authoring API and defaults

Enabled by default in `defaultCoreHarness` with zero config whenever the host provides `CodeUpgradePort`.

```ts
import {
  createCodeUpgradeHarness,
  defaultCodeUpgradeHarness,
  defineHarness,
} from "eve/experimental/harness";

// Tune cadence for high-frequency deployments
export default defineHarness({
  use: [
    createCodeUpgradeHarness({
      afterIdleMs: 5 * 60_000,
      minIntervalMs: 30 * 60_000,
    }),
  ],
});

// Selectively opt out
export default defineHarness({
  codeUpgrade(ctx, below) {
    return isPinnedTenant(ctx) ? "skip" : below();
  },
});
```

```ts
export interface HarnessCodeUpgradeContext extends HarnessObserverContext {
  readonly currentRevision: string;
  readonly targetRevision: string;
  /** "zero" on rebinding hosts (eve dev, FencedActor, WorldActor); "transfer" on pinned Workflow runs. */
  readonly transferCost: "zero" | "transfer";
  readonly lastUpgradedAt?: number;
}

export type CodeUpgradeDecision = "skip" | { readonly afterIdleMs: number };
```

- **Defaults (`defaultCodeUpgradeHarness`):**
  - `transferCost: "zero"` → `{ afterIdleMs: 0 }`.
  - `transferCost: "transfer"` → `afterIdleMs: 300_000` (5 min, preserving 5-minute provider prompt caches and coalescing with `sandbox.idleTimeoutMs`) and `minIntervalMs: 1_800_000` (30 min cooldown, coalescing 100+ deploys/day into bounded `D_1 → D_latest` jumps).
- **Errors and `harness: false`:** A throwing handler logs and falls back to `"skip"` (never fails a turn). Disabling or replacing the default harness sets the bottom value to `"skip"`.
- **Non-overridable safety (below the harness):** Idleness (`canUpgradeSession`), single-owner fencing, `DURABLE_SESSION_VERSION` compatibility, message preservation, and approval tool-version checks.
- **Rebinding hosts note:** On hosts that bind code per turn (`FencedActor`, `WorldActor`, single-deployment Postgres), `"skip"` cannot pin old code once the old process/replica is gone; it governs only active retained leases and in-process agent swaps.

## Narrow host port (exit ramp to `WorldActor`)

```ts
export interface CodeUpgradePort {
  readonly currentRevision: string;
  readonly transferCost: "zero" | "transfer";
  upgrade(targetRevision: string): Promise<"upgraded" | "retained">;
}
```

One method, no two-phase handshake, no checkpoint format.

| Host                                                                                                                                 | `transferCost` | How `upgrade(targetRevision)` works                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local (`eve dev` / `LocalRuntime`)**                                                                                               | `"zero"`       | Pins `SessionAgent` per active turn (fixing mid-turn `liveAgent` `Proxy` tearing and `startInProcessDev` reloads). At idle, if `watched.agent.revision !== pinned.revision`, swaps the pinned `SessionAgent` pointer and calls `forgetSessionLive` (<1 ms).                                                                                                                                                                                                                                                                                                                                   |
| **Self-hosted stateless (`FencedActor`) & future hosted default (`WorldActor`, [#8394](https://github.com/vercel/eve/issues/8394))** | `"zero"`       | Idle sessions hold no lease and naturally execute their next turn on whichever new-code replica handles the request (**0 ms**). If an old replica holds a retained lease when a newer revision arrives or `shutdownSignal` fires, `upgrade()` sets `forceRelease: true` on the existing slice-handover path (<1 ms).                                                                                                                                                                                                                                                                          |
| **Interim hosted Vercel & multi-deployment Postgres (`hosts/workflow/`, `workflowEntry`)**                                           | `"transfer"`   | Requires `capabilities.hookForceClaim` and `capabilities.hookRetention?.active`. Starts a parked successor `workflowEntry` on `targetRevision` passing the existing live in-memory `sessionState` (`DurableSessionState`), `history`, `serializedContext`, `admittedDeliveryKeys`, and remaining timeout directly. `R_new` verifies `DURABLE_SESSION_VERSION` and force-claims inbox hooks; `R_old` drains any rare payload buffered during the claim window and forwards it to `R_new`, then exits (or parks on `R_0`). On any failure, `R_old` clears `observedRevision` and keeps serving. |
| **Single-deployment Postgres / Local World (`deploymentAffinity !== true`)**                                                         | `"zero"`       | `"use step"` already loads new code on the next step for same-`eve`-version deploys; breaking `eve` version changes rely on `StrandedSessionOwnerError` revival. No port needed.                                                                                                                                                                                                                                                                                                                                                                                                              |

**Deleting the interim adapter:** The entire Workflow transfer path sits behind `CodeUpgradePort` inside `hosts/workflow/`. Once hosted `eve` migrates to `WorldActor` ([#8394](https://github.com/vercel/eve/issues/8394)), that adapter deletes in one PR with zero changes to the harness, kernel, or other hosts.

## State, identity, and invariants

- **Preserved:** `sessionId`, public event stream, claimed channel addresses, `history`, `DurableSessionState` (including `defineState`, approvals, `limits.sessionUsage`, `sandboxState`), admitted delivery keys, and the **existing `sessionTimeoutMs` deadline** (an upgrade is not activity).
- **Refreshed on next turn:** Instructions, model, tools, harness stack, and `sandbox.idleTimeoutMs`.

### Invariants

1. **Zero message-path cold-start penalty:** Under `defaultCodeUpgradeHarness`, no incoming message waits on a cross-deployment boot.
2. **One wait authority & clean `serve` upgrade:** Only sessions where `sessionWait().kind === "idle"` **and** no working workflow tasks exist are eligible. Active turns, pending HITL (approvals, questions, OAuth sign-ins, budget prompts), and working tasks/subagents finish on their current deployment uninterrupted. Idle resumable workflow tasks (`defineWorkflowTool({ serve })` and idle workflow-backed subagents) do not block upgrades: once an upgrade commits, the upgraded owner ends those idle runs (`reason: "code-upgrade"`) via `host.cancelWork({ endResumable: true })` so the next call starts fresh on the new deployment. Failed upgrades never touch open `serve` tasks.
3. **No checkpoints or migrations:** The interim Workflow adapter passes live `DurableSessionState` directly and requires exact `DURABLE_SESSION_VERSION` match. Incompatible targets return `"retained"` and clear `observedRevision` so the current owner keeps serving safely.
4. **No lost or duplicated deliveries:** Messages arriving before `upgradeAt` cancel the wait and run on `D_old`. Rare messages arriving during the idle transfer window are either accepted by `R_new` or drained and forwarded by `R_old` before exit; delivery idempotency keys dedupe retries.
5. **Compaction independence:** Compaction never triggers a code upgrade, and a code upgrade never compacts.
6. **Known interim Workflow limitation:** On `hosts/workflow/`, `sessionId === R_0.runId` owns the public stream and encryption key, so `R_0` stays anchored and `D_0` cannot be retired/deleted until hosted sessions move to `WorldActor` ([#8394](https://github.com/vercel/eve/issues/8394), [#8387](https://github.com/vercel/eve/issues/8387)).
