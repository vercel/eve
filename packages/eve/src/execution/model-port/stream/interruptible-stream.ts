import { hasNativeAsyncContext, withoutActiveContextScope } from "#context/container.js";

export function suspendAcrossStreamReads<T>(stream: AsyncIterable<T>): AsyncIterable<T> {
  if (hasNativeAsyncContext) return stream;
  return driveStream(stream, (iterator) => withoutActiveContextScope(() => iterator.next()));
}

export function interruptStreamOnFailure<T>(
  stream: AsyncIterable<T>,
  failureSignal: AbortSignal,
): AsyncIterable<T> {
  return driveStream(stream, (iterator) => nextOrFailure(iterator, failureSignal));
}

async function* driveStream<T>(
  stream: AsyncIterable<T>,
  readNext: (iterator: AsyncIterator<T>) => Promise<IteratorResult<T>>,
): AsyncIterable<T> {
  const iterator = stream[Symbol.asyncIterator]();
  let completed = false;

  try {
    while (true) {
      const result = await readNext(iterator);
      if (result.done) {
        completed = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!completed && iterator.return !== undefined) {
      try {
        const closing = iterator.return();
        void Promise.resolve(closing).catch(() => {});
      } catch {}
    }
  }
}

function nextOrFailure<T>(
  iterator: AsyncIterator<T>,
  failureSignal: AbortSignal,
): Promise<IteratorResult<T>> {
  if (failureSignal.aborted) return Promise.reject(failureSignal.reason);

  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onFailure = (): void => {
      reject(failureSignal.reason);
    };
    failureSignal.addEventListener("abort", onFailure, { once: true });
    let next: Promise<IteratorResult<T>>;
    try {
      next = iterator.next();
    } catch (error) {
      failureSignal.removeEventListener("abort", onFailure);
      reject(error);
      return;
    }
    next.then(
      (result) => {
        failureSignal.removeEventListener("abort", onFailure);
        resolve(result);
      },
      (error: unknown) => {
        failureSignal.removeEventListener("abort", onFailure);
        reject(error);
      },
    );
  });
}
