const START_FAILURE_MARKERS = [
  "[eve] Failed to start server:",
  "[srvx] Failed to start server:",
] as const;

export class BuiltServerPortInUseError extends Error {
  override readonly name = "BuiltServerPortInUseError";
}

function findStartFailureIndex(output: string): number {
  let earliest = -1;
  for (const marker of START_FAILURE_MARKERS) {
    const index = output.indexOf(marker);
    if (index !== -1 && (earliest === -1 || index < earliest)) {
      earliest = index;
    }
  }
  return earliest;
}

export function readBuiltServerStartFailure(
  output: string,
  listen: { readonly host: string; readonly port: number | string; readonly retryHint: string },
): Error | undefined {
  const failureIndex = findStartFailureIndex(output);
  const failureLineEnd = failureIndex === -1 ? -1 : output.indexOf("\n", failureIndex);

  if (failureLineEnd === -1) {
    return undefined;
  }

  const failure = output.slice(failureIndex);

  if (output.slice(failureIndex, failureLineEnd).includes("EADDRINUSE")) {
    return new BuiltServerPortInUseError(
      `Port ${String(listen.port)} on ${listen.host} is already in use. Another process is listening there; stop it or ${listen.retryHint}.`,
    );
  }

  return new Error(
    [`Built eve server failed to start on ${listen.host}:${String(listen.port)}.`, failure].join(
      "\n",
    ),
  );
}
