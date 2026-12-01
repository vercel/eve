import { createHash } from "node:crypto";

const HEX = "0123456789abcdef";

function randomHexId(length: number): string {
  let id: string;
  do {
    id = "";
    for (let i = 0; i < length; i += 1) id += HEX[Math.trunc(Math.random() * 16)];
  } while (!/[1-9a-f]/u.test(id));
  return id;
}

function deriveHexId(key: string, length: number): string {
  const id = createHash("sha256").update(key).digest("hex").slice(0, length);
  return /^0+$/u.test(id) ? `${"0".repeat(length - 1)}1` : id;
}

/**
 * ID generator installed by the host OTel provider for reserved-ID emission. A span
 * whose lifetime crosses durable worker boundaries (`invoke_agent`) is emitted
 * at its terminal; priming the next span id lets that span carry the
 * pre-allocated id its descendants already parented to.
 */
export class AgentSpanIdGenerator {
  #primedSpanId?: string;
  #primedTraceId?: string;

  /** Reserves a span id for a span emitted later via {@link withSpanId}. */
  allocateSpanId = (): string => randomHexId(16);

  /** Derives one span id for a replay-stable instrumentation event. */
  deriveSpanId = (key: string): string => deriveHexId(key, 16);

  deriveTraceId = (key: string): string => deriveHexId(key, 32);

  generateSpanId(): string {
    const primed = this.#primedSpanId;
    this.#primedSpanId = undefined;
    return primed ?? randomHexId(16);
  }

  generateTraceId(): string {
    const primed = this.#primedTraceId;
    this.#primedTraceId = undefined;
    return primed ?? randomHexId(32);
  }

  /** Runs `startSpan` so the next span started carries `spanId`. */
  withSpanId<T>(spanId: string, startSpan: () => T): T {
    this.#primedSpanId = spanId;
    try {
      return startSpan();
    } finally {
      this.#primedSpanId = undefined;
    }
  }

  withTraceId<T>(traceId: string, startSpan: () => T): T {
    this.#primedTraceId = traceId;
    try {
      return startSpan();
    } finally {
      this.#primedTraceId = undefined;
    }
  }
}
