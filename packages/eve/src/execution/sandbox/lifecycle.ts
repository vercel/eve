export type SandboxLifecycleEvent =
  | {
      readonly kind: "mutated";
      readonly sessionId: string;
      readonly paths?: readonly string[];
    }
  | {
      readonly kind: "recreated";
      readonly sessionId: string;
    }
  | {
      readonly kind: "stopped";
      readonly sessionId: string;
      readonly reason: "stopped" | "deleted" | "session-end";
    };

export type SandboxLifecycleListener = (event: SandboxLifecycleEvent) => void;

const listeners = new Set<SandboxLifecycleListener>();

export function onSandboxLifecycle(listener: SandboxLifecycleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitSandboxLifecycle(event: SandboxLifecycleEvent): void {
  for (const listener of listeners) {
    listener(event);
  }
}
