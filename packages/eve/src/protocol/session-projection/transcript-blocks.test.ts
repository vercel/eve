import { describe, expect, it } from "vitest";

import type { SessionEvent } from "#protocol/session-event.js";
import {
  createTranscriptBlockState,
  reduceTranscriptBlockEvents,
  reduceTranscriptBlocks,
  selectPendingApprovals,
  selectTurnTranscriptBlocks,
} from "#protocol/session-projection/transcript-blocks.js";

describe("transcript-blocks reducer", () => {
  it("keeps pre-tool prose and post-tool prose in separate step-scoped TextBlocks across a multi-step tool turn", () => {
    const turnScope = { turnId: "turn_0" };
    const run0Scope = { runId: "run_0", turnId: "turn_0" };
    const run1Scope = { runId: "run_1", turnId: "turn_0" };

    let state = createTranscriptBlockState();
    state = reduceTranscriptBlocks(state, {
      data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
      scope: turnScope,
      type: "turn.started",
    });
    state = reduceTranscriptBlocks(state, {
      data: { owner: { turnId: "turn_0" }, runId: "run_0" },
      scope: run0Scope,
      type: "model.requested",
    });

    const streamingStart = reduceTranscriptBlocks(state, {
      data: { delta: "Checking ", kind: "text", partId: "p_0" },
      scope: run0Scope,
      type: "content.delta",
    });
    expect(selectTurnTranscriptBlocks(streamingStart, "turn_0")).toEqual([
      {
        id: "text:p_0",
        kind: "text",
        partId: "p_0",
        phase: "narration",
        runId: "run_0",
        stepIndex: 0,
        streaming: true,
        text: "Checking ",
        turnId: "turn_0",
      },
    ]);

    const streamingMore = reduceTranscriptBlocks(streamingStart, {
      data: { delta: "the repository.", partId: "p_0" },
      type: "content.delta",
    });
    expect(selectTurnTranscriptBlocks(streamingStart, "turn_0")[0]).toMatchObject({
      text: "Checking ",
    });
    expect(selectTurnTranscriptBlocks(streamingMore, "turn_0")[0]).toMatchObject({
      streaming: true,
      text: "Checking the repository.",
    });

    const afterStep0 = reduceTranscriptBlockEvents(
      [
        {
          data: {
            kind: "text",
            partId: "p_0",
            phase: "narration",
            runId: "run_0",
            value: "Checking the repository.",
          },
          scope: run0Scope,
          type: "content.completed",
        },
        {
          data: { callId: "call_read", delta: '{"path":', kind: "tool", name: "read_file" },
          scope: run0Scope,
          type: "call.input",
        },
        {
          data: { callId: "call_read", delta: '"src/index.ts"}' },
          type: "call.input",
        },
        {
          data: {
            callId: "call_read",
            capability: { kind: "tool", name: "read_file" },
            input: { path: "src/index.ts" },
            owner: { runId: "run_0" },
          },
          scope: run0Scope,
          type: "call.requested",
        },
        {
          data: {
            callId: "call_lint",
            capability: { kind: "tool", label: "Run lint", name: "lint" },
            input: {},
            owner: { runId: "run_0" },
          },
          scope: run0Scope,
          type: "call.requested",
        },
        {
          data: { callId: "call_read" },
          scope: run0Scope,
          type: "call.started",
        },
        {
          data: { callId: "call_read", output: { linesRead: 42 } },
          scope: run0Scope,
          type: "call.progress",
        },
        {
          data: { callId: "call_read", outcome: "completed", output: { content: "ok" } },
          scope: run0Scope,
          type: "call.settled",
        },
        {
          data: {
            callId: "call_lint",
            error: { code: "LINT_FAILED", message: "1 warning" },
            outcome: "failed",
          },
          scope: run0Scope,
          type: "call.settled",
        },
        {
          data: { finishReason: "tool-calls", outcome: "completed", runId: "run_0" },
          scope: run0Scope,
          type: "model.settled",
        },
      ],
      streamingMore,
    );

    const settled = reduceTranscriptBlockEvents(
      [
        {
          data: { owner: { turnId: "turn_0" }, runId: "run_1" },
          scope: run1Scope,
          type: "model.requested",
        },
        {
          data: { delta: "Everything ", kind: "text", partId: "p_1" },
          scope: run1Scope,
          type: "content.delta",
        },
        {
          data: { delta: "is checked.", partId: "p_1" },
          type: "content.delta",
        },
        {
          data: {
            kind: "text",
            partId: "p_1",
            phase: "reply",
            runId: "run_1",
            value: "Everything is checked.",
          },
          scope: run1Scope,
          type: "content.completed",
        },
        {
          data: { finishReason: "stop", outcome: "completed", runId: "run_1" },
          scope: run1Scope,
          type: "model.settled",
        },
        {
          data: { outcome: "completed", reply: ["p_1"], turnId: "turn_0" },
          scope: turnScope,
          type: "turn.settled",
        },
      ],
      afterStep0,
    );

    const blocks = selectTurnTranscriptBlocks(settled, "turn_0");
    expect(blocks).toEqual([
      {
        id: "text:p_0",
        kind: "text",
        partId: "p_0",
        phase: "narration",
        runId: "run_0",
        stepIndex: 0,
        streaming: false,
        text: "Checking the repository.",
        turnId: "turn_0",
      },
      {
        calls: [
          {
            callId: "call_read",
            capabilityKind: "tool",
            input: { path: "src/index.ts" },
            inputText: '{"path":"src/index.ts"}',
            label: "Read file",
            name: "read_file",
            outcome: "completed",
            output: { content: "ok" },
            progressOutput: { linesRead: 42 },
            status: "completed",
          },
          {
            callId: "call_lint",
            capabilityKind: "tool",
            error: { code: "LINT_FAILED", message: "1 warning" },
            input: {},
            label: "Run lint",
            name: "lint",
            outcome: "failed",
            status: "error",
          },
        ],
        id: "tools:turn_0:0:run_0",
        kind: "tool-group",
        runId: "run_0",
        stepIndex: 0,
        turnId: "turn_0",
      },
      {
        id: "text:p_1",
        kind: "text",
        partId: "p_1",
        phase: "reply",
        runId: "run_1",
        stepIndex: 1,
        streaming: false,
        text: "Everything is checked.",
        turnId: "turn_0",
      },
    ]);
    expect(settled.turns.turn_0).toEqual({
      outcome: "completed",
      status: "settled",
      stepCount: 2,
      turnId: "turn_0",
    });
    expect(settled.activeTurnId).toBeUndefined();
  });

  it("streams and finalizes reasoning blocks alongside text blocks per step", () => {
    const scope = { runId: "run_0", turnId: "turn_0" };
    const midStream = reduceTranscriptBlockEvents([
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.started",
      },
      { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, scope, type: "model.requested" },
      { data: { delta: "First ", kind: "reasoning", partId: "r_0" }, scope, type: "content.delta" },
      { data: { delta: "thought.", partId: "r_0" }, type: "content.delta" },
    ]);

    expect(selectTurnTranscriptBlocks(midStream, "turn_0")).toEqual([
      {
        id: "reasoning:r_0",
        kind: "reasoning",
        partId: "r_0",
        runId: "run_0",
        stepIndex: 0,
        streaming: true,
        text: "First thought.",
        turnId: "turn_0",
      },
    ]);

    const done = reduceTranscriptBlockEvents(
      [
        {
          data: {
            kind: "reasoning",
            partId: "r_0",
            phase: "narration",
            runId: "run_0",
            value: "First thought.",
          },
          scope,
          type: "content.completed",
        },
        {
          data: {
            kind: "text",
            partId: "t_0",
            phase: "reply",
            runId: "run_0",
            value: "Final answer.",
          },
          scope,
          type: "content.completed",
        },
      ],
      midStream,
    );

    expect(selectTurnTranscriptBlocks(done, "turn_0")).toEqual([
      {
        id: "reasoning:r_0",
        kind: "reasoning",
        partId: "r_0",
        runId: "run_0",
        stepIndex: 0,
        streaming: false,
        text: "First thought.",
        turnId: "turn_0",
      },
      {
        id: "text:t_0",
        kind: "text",
        partId: "t_0",
        phase: "reply",
        runId: "run_0",
        stepIndex: 0,
        streaming: false,
        text: "Final answer.",
        turnId: "turn_0",
      },
    ]);
  });

  it("tracks pending approvals, resolves them on interaction.settled, and marks rejected tools as denied", () => {
    const turnScope = { turnId: "turn_0" };
    const runScope = { runId: "run_0", turnId: "turn_0" };
    const approvalRequest = {
      kind: "approval" as const,
      options: [
        { id: "approve", label: "Approve" },
        { id: "deny", label: "Deny" },
      ],
      prompt: "Deploy to production?",
    };

    const waiting = reduceTranscriptBlockEvents([
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: turnScope,
        type: "turn.started",
      },
      {
        data: { owner: { turnId: "turn_0" }, runId: "run_0" },
        scope: runScope,
        type: "model.requested",
      },
      {
        data: {
          callId: "call_deploy",
          capability: { kind: "tool", name: "deploy" },
          input: { env: "prod" },
          owner: { runId: "run_0" },
        },
        scope: runScope,
        type: "call.requested",
      },
      {
        data: {
          interactionId: "int_1",
          request: approvalRequest,
          subject: { callId: "call_deploy" },
        },
        scope: turnScope,
        type: "interaction.opened",
      },
    ]);

    expect(selectPendingApprovals(waiting, "turn_0")).toEqual([
      {
        callId: "call_deploy",
        id: "approval:int_1",
        interactionId: "int_1",
        interactionKind: "approval",
        kind: "pending-approval",
        request: approvalRequest,
        status: "pending",
        stepIndex: 0,
        turnId: "turn_0",
      },
    ]);

    const resolved = reduceTranscriptBlockEvents(
      [
        {
          data: {
            interactionId: "int_1",
            outcome: "declined",
            reason: "Not during freeze",
            response: { optionId: "deny" },
          },
          scope: turnScope,
          type: "interaction.settled",
        },
        {
          data: {
            callId: "call_deploy",
            cause: { interactionId: "int_1" },
            outcome: "rejected",
            reason: "Not during freeze",
          },
          scope: runScope,
          type: "call.settled",
        },
      ],
      waiting,
    );

    expect(selectPendingApprovals(resolved, "turn_0")).toEqual([]);
    expect(selectTurnTranscriptBlocks(resolved, "turn_0")).toEqual([
      {
        calls: [
          {
            callId: "call_deploy",
            capabilityKind: "tool",
            input: { env: "prod" },
            label: "Deploy",
            name: "deploy",
            outcome: "rejected",
            reason: "Not during freeze",
            status: "denied",
          },
        ],
        id: "tools:turn_0:0:run_0",
        kind: "tool-group",
        runId: "run_0",
        stepIndex: 0,
        turnId: "turn_0",
      },
      {
        callId: "call_deploy",
        id: "approval:int_1",
        interactionId: "int_1",
        interactionKind: "approval",
        kind: "pending-approval",
        outcome: "declined",
        reason: "Not during freeze",
        request: approvalRequest,
        response: { optionId: "deny" },
        status: "resolved",
        stepIndex: 0,
        turnId: "turn_0",
      },
    ]);
  });

  it("tracks in-turn and out-of-turn context activity while ignoring compaction summary runs", () => {
    const runningCompaction = reduceTranscriptBlockEvents([
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.started",
      },
      {
        data: {
          changeId: "chg_auto",
          kind: "compaction",
          trigger: { inputTokens: 96_000 },
          turnId: "turn_0",
        },
        scope: { changeId: "chg_auto", turnId: "turn_0" },
        type: "context.started",
      },
      {
        data: { owner: { changeId: "chg_auto" }, runId: "run_summary" },
        scope: { changeId: "chg_auto", runId: "run_summary" },
        type: "model.requested",
      },
      {
        data: { delta: "Internal compaction summary", kind: "text", partId: "p_summary" },
        scope: { changeId: "chg_auto", runId: "run_summary" },
        type: "content.delta",
      },
      {
        data: {
          kind: "text",
          partId: "p_summary",
          phase: "reply",
          runId: "run_summary",
          value: "Internal compaction summary",
        },
        scope: { changeId: "chg_auto", runId: "run_summary" },
        type: "content.completed",
      },
    ]);

    expect(selectTurnTranscriptBlocks(runningCompaction, "turn_0")).toEqual([
      {
        activityKind: "compaction",
        changeId: "chg_auto",
        id: "context:chg_auto",
        kind: "context-activity",
        status: "running",
        stepIndex: 0,
        trigger: { inputTokens: 96_000 },
        turnId: "turn_0",
      },
    ]);

    const afterManual = reduceTranscriptBlockEvents(
      [
        {
          data: { changeId: "chg_auto", kind: "compaction", outcome: "completed" },
          scope: { changeId: "chg_auto", turnId: "turn_0" },
          type: "context.settled",
        },
        {
          data: { outcome: "completed", turnId: "turn_0" },
          scope: { turnId: "turn_0" },
          type: "turn.settled",
        },
        {
          data: { changeId: "chg_manual", kind: "compaction" },
          scope: { changeId: "chg_manual" },
          type: "context.started",
        },
        {
          data: { changeId: "chg_manual", kind: "compaction", outcome: "completed" },
          scope: { changeId: "chg_manual" },
          type: "context.settled",
        },
        {
          data: { changeId: "chg_clear", kind: "clear", outcome: "completed", selects: null },
          scope: { changeId: "chg_clear" },
          type: "context.settled",
        },
      ],
      runningCompaction,
    );

    expect(selectTurnTranscriptBlocks(afterManual, "turn_0")).toEqual([
      {
        activityKind: "compaction",
        changeId: "chg_auto",
        id: "context:chg_auto",
        kind: "context-activity",
        status: "completed",
        stepIndex: 0,
        trigger: { inputTokens: 96_000 },
        turnId: "turn_0",
      },
    ]);
    expect(afterManual.blocks).toEqual([
      {
        activityKind: "compaction",
        changeId: "chg_auto",
        id: "context:chg_auto",
        kind: "context-activity",
        status: "completed",
        stepIndex: 0,
        trigger: { inputTokens: 96_000 },
        turnId: "turn_0",
      },
      {
        activityKind: "compaction",
        changeId: "chg_manual",
        id: "context:chg_manual",
        kind: "context-activity",
        status: "completed",
      },
      {
        activityKind: "clear",
        changeId: "chg_clear",
        id: "context:chg_clear",
        kind: "context-activity",
        status: "completed",
      },
    ]);
  });

  it("drops abandoned model run previews and supports clean turn-indexed slicing across multiple turns", () => {
    const events: SessionEvent[] = [
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.started",
      },
      {
        data: { owner: { turnId: "turn_0" }, runId: "run_abandoned" },
        scope: { runId: "run_abandoned", turnId: "turn_0" },
        type: "model.requested",
      },
      {
        data: { delta: "Stale draft", kind: "text", partId: "p_stale" },
        scope: { runId: "run_abandoned", turnId: "turn_0" },
        type: "content.delta",
      },
      {
        data: { outcome: "abandoned", runId: "run_abandoned" },
        scope: { runId: "run_abandoned", turnId: "turn_0" },
        type: "model.settled",
      },
      {
        data: { owner: { turnId: "turn_0" }, runId: "run_final" },
        scope: { runId: "run_final", turnId: "turn_0" },
        type: "model.requested",
      },
      {
        data: {
          kind: "text",
          partId: "p_turn0",
          phase: "reply",
          runId: "run_final",
          value: "Turn zero reply.",
        },
        scope: { runId: "run_final", turnId: "turn_0" },
        type: "content.completed",
      },
      {
        data: { outcome: "completed", reply: ["p_turn0"], turnId: "turn_0" },
        scope: { turnId: "turn_0" },
        type: "turn.settled",
      },
      {
        data: { cause: { deliveryId: "d_1" }, follows: "turn_0", turnId: "turn_1" },
        scope: { turnId: "turn_1" },
        type: "turn.started",
      },
      {
        data: { owner: { turnId: "turn_1" }, runId: "run_turn1" },
        scope: { runId: "run_turn1", turnId: "turn_1" },
        type: "model.requested",
      },
      {
        data: {
          kind: "text",
          partId: "p_turn1",
          phase: "reply",
          runId: "run_turn1",
          value: "Turn one reply.",
        },
        scope: { runId: "run_turn1", turnId: "turn_1" },
        type: "content.completed",
      },
      {
        data: { outcome: "completed", reply: ["p_turn1"], turnId: "turn_1" },
        scope: { turnId: "turn_1" },
        type: "turn.settled",
      },
    ];

    const state = reduceTranscriptBlockEvents(events);
    expect(state.turnOrder).toEqual(["turn_0", "turn_1"]);
    expect(selectTurnTranscriptBlocks(state, "turn_0")).toEqual([
      {
        id: "text:p_turn0",
        kind: "text",
        partId: "p_turn0",
        phase: "reply",
        runId: "run_final",
        stepIndex: 1,
        streaming: false,
        text: "Turn zero reply.",
        turnId: "turn_0",
      },
    ]);
    expect(selectTurnTranscriptBlocks(state, "turn_1")).toEqual([
      {
        id: "text:p_turn1",
        kind: "text",
        partId: "p_turn1",
        phase: "reply",
        runId: "run_turn1",
        stepIndex: 0,
        streaming: false,
        text: "Turn one reply.",
        turnId: "turn_1",
      },
    ]);
    expect(selectTurnTranscriptBlocks(state, "turn_missing")).toEqual([]);
  });

  it("clears unfinished call.input previews when their model run settles without call.requested", () => {
    const scope = { runId: "run_0", turnId: "turn_0" };
    const state = reduceTranscriptBlockEvents(
      [
        {
          data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
          scope: { turnId: "turn_0" },
          type: "turn.started",
        },
        { data: { owner: { turnId: "turn_0" }, runId: "run_0" }, scope, type: "model.requested" },
        {
          data: { callId: "call_preview", delta: '{"path":"a.ts"}', name: "read_file" },
          scope,
          type: "call.input",
        },
        { data: { outcome: "failed", runId: "run_0" }, scope, type: "model.settled" },
      ],
      createTranscriptBlockState(),
    );

    expect(state.blocks).toEqual([]);
    expect(selectTurnTranscriptBlocks(state, "turn_0")).toEqual([]);
  });
});
