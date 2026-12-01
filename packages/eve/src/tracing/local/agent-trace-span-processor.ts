import type { SpanProcessor } from "#compiled/@vercel/otel/index.js";
import { isAgentActivationSpan, isDirectToolCallSpan } from "#tracing/local/inspection.js";

const REMEMBERED_TRACE_LIMIT = 2048;

interface SpanLike {
  readonly name?: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly instrumentationScope?: { readonly name?: string };
  readonly spanContext: () => { readonly spanId?: string; readonly traceId: string };
}

const isSpanLike = (v: unknown): v is SpanLike =>
  typeof v === "object" &&
  v !== null &&
  "attributes" in v &&
  "spanContext" in v &&
  typeof (v as SpanLike).spanContext === "function";

export class AgentTraceSpanProcessor implements SpanProcessor {
  readonly #children: readonly SpanProcessor[];
  readonly #owned = new Set<string>();
  readonly #completed = new Set<string>();
  readonly #remembered = new Set<string>();
  readonly #directCalls = new Map<string, Set<string>>();
  readonly #ownership = new Map<
    string,
    { readonly conversationId: string; readonly ownerRunId?: string }
  >();

  constructor(children: readonly SpanProcessor[]) {
    this.#children = children;
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.#children.map((c) => c.forceFlush()));
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.#children.map((c) => c.shutdown()));
  }

  activeTraceIds(): ReadonlySet<string> {
    return this.#owned;
  }

  onStart(span: unknown, parentContext: unknown): void {
    if (!isSpanLike(span)) return;
    if (isDirectToolCallSpan(span)) this.#startDirectCall(span);
    const conversationId = span.attributes["gen_ai.conversation.id"];
    const runId = span.attributes["agent.run.id"];
    if (typeof conversationId === "string") {
      const { traceId } = span.spanContext();
      if (!this.#owned.has(traceId) && !this.#remembered.has(traceId)) {
        this.#owned.add(traceId);
        this.#ownership.set(traceId, {
          conversationId,
          ownerRunId: typeof runId === "string" ? runId : undefined,
        });
      } else if (
        this.#ownership.get(traceId)?.ownerRunId === undefined &&
        typeof runId === "string"
      ) {
        this.#ownership.set(traceId, { conversationId, ownerRunId: runId });
      }
    }
    if (!this.#accepts(span)) return;
    for (const c of this.#children) c.onStart(span, parentContext);
  }

  onEnd(span: unknown): void {
    if (!isSpanLike(span) || !this.#accepts(span)) return;
    for (const c of this.#children) c.onEnd(span);
    const { traceId, spanId } = span.spanContext();
    const own = this.#ownership.get(traceId);
    if (
      isAgentActivationSpan({ name: span.name ?? "", attributes: span.attributes }) &&
      own?.ownerRunId === span.attributes["agent.run.id"] &&
      own?.conversationId === span.attributes["gen_ai.conversation.id"]
    )
      this.#completed.add(traceId);
    if (isDirectToolCallSpan(span) && spanId !== undefined) {
      const open = this.#directCalls.get(traceId);
      if (open?.delete(spanId) && open.size === 0) {
        this.#directCalls.delete(traceId);
        this.#completed.add(traceId);
      }
    }
  }

  releaseCompletedTraces(): boolean {
    if (this.#completed.size === 0) return false;
    for (const id of this.#completed) {
      this.#owned.delete(id);
      this.#ownership.delete(id);
      this.#remembered.add(id);
    }
    this.#completed.clear();
    while (this.#remembered.size > REMEMBERED_TRACE_LIMIT)
      this.#remembered.delete(this.#remembered.values().next().value!);
    return true;
  }

  releaseConversation(conversationId: string): boolean {
    let released = false;
    for (const [id, own] of this.#ownership) {
      if (own.conversationId !== conversationId) continue;
      released = true;
      this.#owned.delete(id);
      this.#completed.delete(id);
      this.#ownership.delete(id);
      this.#directCalls.delete(id);
    }
    return released;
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
    const runId = span.attributes["agent.run.id"];
    this.#completed.delete(traceId);
    this.#remembered.delete(traceId);
    this.#owned.add(traceId);
    this.#ownership.set(traceId, {
      conversationId,
      ownerRunId: typeof runId === "string" ? runId : undefined,
    });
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
