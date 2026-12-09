const clientContextKey = "__eveClientContext";

type ClientContextCarrier = {
  [clientContextKey]?: readonly string[];
};

export interface WakingTurnInputLike {
  readonly context?: readonly unknown[];
  readonly message?: unknown;
  readonly outputSchema?: unknown;
  readonly runtimeActionResults?: readonly unknown[];
}

export function attachClientContext<T extends object>(
  target: T,
  context: readonly string[] | undefined,
): T {
  if (context !== undefined) {
    (target as T & ClientContextCarrier)[clientContextKey] = context;
  }
  return target;
}

export function readClientContext(target: object | undefined): readonly string[] | undefined {
  return (target as ClientContextCarrier | undefined)?.[clientContextKey];
}

export function hasEphemeralClientContext(target: object | undefined): boolean {
  return readClientContext(target) !== undefined;
}

export function omitClientContext<T extends object>(target: T): T {
  if (readClientContext(target) === undefined) return target;
  const { [clientContextKey]: _clientContext, ...rest } = target as T & ClientContextCarrier;
  return rest as T;
}

export function preserveClientContext<T extends object>(target: T, source: object | undefined): T {
  return attachClientContext(omitClientContext(target), readClientContext(source));
}

export function hasWakingTurnInput(input: WakingTurnInputLike | undefined): boolean {
  return (
    input !== undefined &&
    (input.message !== undefined ||
      (input.context?.length ?? 0) > 0 ||
      input.outputSchema !== undefined ||
      (input.runtimeActionResults?.length ?? 0) > 0)
  );
}
