import { chmod, mkdir, readdir, readFile, stat, symlink } from "node:fs/promises";
import { join } from "node:path";

import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";

import {
  LocalTraceSpanProcessor,
  resolveLocalTraceSchemaDirectory,
  resolveLocalTraceSegmentsDirectory,
} from "#instrumentation/tracing/local/trace-span-processor.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();

describe("LocalTraceSpanProcessor", () => {
  it.skipIf(process.platform === "win32")(
    "creates local trace directories with 0o700 and .otlp.json files with 0o600",
    async () => {
      const appRoot = await createScratchDirectory("eve-local-trace-perms-");
      const processor = new LocalTraceSpanProcessor(appRoot);
      const provider = new BasicTracerProvider({
        spanProcessors: [processor],
      });

      const span = provider.getTracer("local-trace-perms-test").startSpan("agent.turn", {
        attributes: {
          "gen_ai.conversation.id": "conv-perms-1",
          "gen_ai.input.messages": "user secret prompt",
        },
      });
      const { spanId, traceId } = span.spanContext();
      span.end();

      await processor.forceFlush();
      await provider.shutdown();

      const storeDirectory = join(appRoot, ".eve", "traces");
      const schemaDirectory = resolveLocalTraceSchemaDirectory(appRoot);
      const traceDirectory = join(schemaDirectory, traceId);
      const segmentsDirectory = resolveLocalTraceSegmentsDirectory(appRoot, traceId);
      const segmentPath = join(segmentsDirectory, `${spanId}.otlp.json`);

      expect((await stat(storeDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(schemaDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(traceDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(segmentsDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(segmentPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(segmentPath, "utf8")).toContain("user secret prompt");
    },
  );

  it.skipIf(process.platform === "win32")(
    "tightens pre-existing permissive local trace directories to 0o700",
    async () => {
      const appRoot = await createScratchDirectory("eve-local-trace-existing-perms-");
      const storeDirectory = join(appRoot, ".eve", "traces");
      const schemaDirectory = resolveLocalTraceSchemaDirectory(appRoot);
      await mkdir(schemaDirectory, { recursive: true });
      await chmod(storeDirectory, 0o755);
      await chmod(schemaDirectory, 0o755);

      const processor = new LocalTraceSpanProcessor(appRoot);
      const provider = new BasicTracerProvider({
        spanProcessors: [processor],
      });

      const span = provider.getTracer("local-trace-perms-test").startSpan("agent.turn");
      const { spanId, traceId } = span.spanContext();
      span.end();

      await processor.forceFlush();
      await provider.shutdown();

      const traceDirectory = join(schemaDirectory, traceId);
      const segmentsDirectory = resolveLocalTraceSegmentsDirectory(appRoot, traceId);
      const segmentPath = join(segmentsDirectory, `${spanId}.otlp.json`);

      expect((await stat(storeDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(schemaDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(traceDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(segmentsDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(segmentPath)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects symlinked trace directories without modifying target permissions or writing through them",
    async () => {
      const appRoot = await createScratchDirectory("eve-local-trace-symlink-");
      const externalTarget = await createScratchDirectory("eve-local-trace-target-");
      await chmod(externalTarget, 0o755);
      await mkdir(join(appRoot, ".eve"), { recursive: true });
      await symlink(externalTarget, join(appRoot, ".eve", "traces"));

      const processor = new LocalTraceSpanProcessor(appRoot);
      const provider = new BasicTracerProvider({
        spanProcessors: [processor],
      });

      const span = provider.getTracer("local-trace-perms-test").startSpan("agent.turn");
      span.end();

      await processor.forceFlush();
      await provider.shutdown();

      expect((await stat(externalTarget)).mode & 0o777).toBe(0o755);
      expect(await readdir(externalTarget)).toEqual([]);
    },
  );
});
