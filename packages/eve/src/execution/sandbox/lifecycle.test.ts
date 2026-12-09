import { describe, expect, it } from "vitest";

import {
  emitSandboxLifecycle,
  onSandboxLifecycle,
  type SandboxLifecycleEvent,
} from "#execution/sandbox/lifecycle.js";
import { cacheRefBytes, readCachedRefBytes } from "#internal/attachments/sandbox-ref-cache.js";

describe("sandbox lifecycle bus", () => {
  it("notifies subscribers and evicts cached sandbox refs on mutated, recreated, and stopped events", () => {
    const seen: SandboxLifecycleEvent[] = [];
    const unsubscribe = onSandboxLifecycle((event) => seen.push(event));
    try {
      const refA = { mediaType: "image/png", path: "/workspace/a.png", size: 3 };
      const refB = { mediaType: "image/png", path: "/workspace/b.png", size: 3 };

      cacheRefBytes("sbx-session-1", "gen-1", refA, Buffer.from("aaa"));
      cacheRefBytes("sbx-session-1", "gen-1", refB, Buffer.from("bbb"));

      emitSandboxLifecycle({
        kind: "mutated",
        paths: ["/workspace/a.png"],
        sessionId: "sbx-session-1",
      });
      expect(readCachedRefBytes("sbx-session-1", "gen-1", refA)).toBeUndefined();
      expect(readCachedRefBytes("sbx-session-1", "gen-1", refB)?.toString()).toBe("bbb");

      emitSandboxLifecycle({ kind: "recreated", sessionId: "sbx-session-1" });
      expect(readCachedRefBytes("sbx-session-1", "gen-1", refB)).toBeUndefined();

      cacheRefBytes("sbx-session-1", "gen-2", refA, Buffer.from("ccc"));
      emitSandboxLifecycle({ kind: "stopped", reason: "deleted", sessionId: "sbx-session-1" });
      expect(readCachedRefBytes("sbx-session-1", "gen-2", refA)).toBeUndefined();

      expect(seen.map((e) => e.kind)).toEqual(["mutated", "recreated", "stopped"]);
    } finally {
      unsubscribe();
    }
  });
});
