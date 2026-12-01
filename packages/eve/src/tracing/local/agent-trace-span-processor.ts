import type { SpanProcessor } from "#compiled/@vercel/otel/index.js";

import { isAgentActivationSpan, isDirectToolCallSpan } from "#tracing/local/trace-reader.js";
import { isSpanLike, type SpanLike } from "#tracing/local/trace-span-processor.js";

const REMEMBERED_TRACE_LIMIT = 2048;

interface TraceOwner {
  readonly conversationId: string;
  readonly ownerRunId?: string;
}

const runIdOf = (span: SpanLike): string | undefined => {
  const runId = span.attributes["agent.run.id"];
  return typeof runId === "string" ? runId : undefined;
};

export class AgentTraceSpanProcessor implements SpanProcessor {
  readonly #children: readonly SpanProcessor[];
  readonly #owned = new Set<string>();
  readonly #completed = new Set<string>();
  readonly #remembered = new Set<string>();
  readonly #directCalls = new Map<string, Set<string>>();
  readonly #owners = new Map<string, TraceOwner>();

  constructor(children: readonly SpanProcessor[]) {
    this.#children = children;
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.#children.map((child) => child.forceFlush()));
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.#children.map((child) => child.shutdown()));
  }

  activeTraceIds(): ReadonlySet<string> {
    return this.#owned;
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (!isSpanLike(span)) return;
    if (isDirectToolCallSpan(span)) this.#startDirectCall(span);
    this.#adoptOwner(span);
    if (!this.#accepts(span)) return;
    for (const child of this.#children) child.onStart(span, parentContext);
  }

  onEnd(span: unknown): void {
    if (!isSpanLike(span) || !this.#accepts(span)) return;
    for (const child of this.#children) child.onEnd(span);
    this.#trackCompletion(span);
  }

  releaseCompletedTraces(): boolean {
    if (this.#completed.size === 0) return false;
    for (const traceId of this.#completed) {
      this.#owned.delete(traceId);
      this.#owners.delete(traceId);
      this.#remembered.add(traceId);
    }
    this.#completed.clear();
    while (this.#remembered.size > REMEMBERED_TRACE_LIMIT)
      this.#remembered.delete(this.#remembered.values().next().value!);
    return true;
  }

  releaseConversation(conversationId: string): boolean {
    let released = false;
    for (const [traceId, owner] of this.#owners) {
      if (owner.conversationId !== conversationId) continue;
      released = true;
      this.#owned.delete(traceId);
      this.#completed.delete(traceId);
      this.#owners.delete(traceId);
      this.#directCalls.delete(traceId);
    }
    return released;
  }

  #adoptOwner(span: SpanLike): void {
    const conversationId = span.attributes["gen_ai.conversation.id"];
    if (typeof conversationId !== "string") return;
    const { traceId } = span.spanContext();
    const owner = this.#owners.get(traceId);
    if (owner === undefined && !this.#remembered.has(traceId)) {
      this.#owned.add(traceId);
      this.#owners.set(traceId, { conversationId, ownerRunId: runIdOf(span) });
      return;
    }
    const runId = runIdOf(span);
    if (owner?.ownerRunId === undefined && runId !== undefined)
      this.#owners.set(traceId, { conversationId, ownerRunId: runId });
  }

  #trackCompletion(span: SpanLike): void {
    const { spanId, traceId } = span.spanContext();
    if (this.#completesActivation(span, traceId)) this.#completed.add(traceId);
    if (isDirectToolCallSpan(span) && spanId !== undefined)
      this.#completeDirectCall(traceId, spanId);
  }

  #completesActivation(span: SpanLike, traceId: string): boolean {
    const owner = this.#owners.get(traceId);
    return (
      isAgentActivationSpan({ attributes: span.attributes, name: span.name ?? "" }) &&
      owner?.ownerRunId === span.attributes["agent.run.id"] &&
      owner?.conversationId === span.attributes["gen_ai.conversation.id"]
    );
  }

  #completeDirectCall(traceId: string, spanId: string): void {
    const open = this.#directCalls.get(traceId);
    if (open === undefined || !open.delete(spanId) || open.size > 0) return;
    this.#directCalls.delete(traceId);
    this.#completed.add(traceId);
  }

  #startDirectCall(span: SpanLike): void {
    const { spanId, traceId } = span.spanContext();
    if (spanId === undefined) return;
    const open = this.#directCalls.get(traceId);
    if (open !== undefined) {
      open.add(spanId);
      this.#completed.delete(traceId);
      return;
    }
    if (this.#owned.has(traceId) && !this.#completed.has(traceId)) return;
    const conversationId = span.attributes["gen_ai.conversation.id"];
    if (typeof conversationId !== "string") return;
    this.#completed.delete(traceId);
    this.#remembered.delete(traceId);
    this.#owned.add(traceId);
    this.#owners.set(traceId, { conversationId, ownerRunId: runIdOf(span) });
    this.#directCalls.set(traceId, new Set([spanId]));
  }

  #accepts(span: SpanLike): boolean {
    const { traceId } = span.spanContext();
    return (
      span.instrumentationScope?.name !== "workflow" &&
      (this.#owned.has(traceId) || this.#remembered.has(traceId))
    );
  }
}
