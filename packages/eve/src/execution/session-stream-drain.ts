export const SESSION_STREAM_DRAIN = Symbol.for("WORKFLOW_STREAM_DRAIN");

export type SessionStreamDrain = () => Promise<void>;

export function sessionStreamDrainOf(
  stream: WritableStream<Uint8Array>,
): SessionStreamDrain | undefined {
  const drain: unknown = Reflect.get(stream, SESSION_STREAM_DRAIN);
  if (typeof drain !== "function") return undefined;
  return async () => {
    await drain.call(stream);
  };
}

export function withSessionStreamDrain<S extends WritableStream<Uint8Array>>(
  stream: S,
  drain: SessionStreamDrain,
): S {
  Object.defineProperty(stream, SESSION_STREAM_DRAIN, {
    value: drain,
    enumerable: false,
    writable: false,
  });
  return stream;
}
