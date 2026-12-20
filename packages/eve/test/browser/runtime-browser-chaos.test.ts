import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, "src");
const COMPILED_ROOT = join(PACKAGE_ROOT, ".generated", "compiled");

interface RuntimeBrowserBundle {
  readonly code: string;
  readonly exports: readonly string[];
  readonly imports: readonly string[];
}

const BROWSER_ENTRY = "\0eve-runtime-browser-entry";
const BROWSER_ENTRY_SOURCE = [
  'export { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";',
  'export { createRuntime } from "#hosts/runtime/create-runtime.js";',
  'export { indexedDb, memory, storage } from "#hosts/runtime/fenced-strategy.js";',
  'export { DEFAULT_SLEEP as sleep } from "#tools/core-default-tools.js";',
].join("\n");

async function buildRuntimeBrowserBundle(): Promise<RuntimeBrowserBundle> {
  const require = createRequire(import.meta.url);
  const { rolldown } = require("rolldown") as {
    rolldown(input: Record<string, unknown>): Promise<{
      generate(output: Record<string, unknown>): Promise<{
        readonly output: readonly {
          readonly type: string;
          readonly code?: string;
          readonly exports?: readonly string[];
          readonly imports?: readonly string[];
        }[];
      }>;
      close(): Promise<void>;
    }>;
  };
  const bundle = await rolldown({
    input: BROWSER_ENTRY,
    platform: "browser",
    plugins: [
      {
        name: "eve-runtime-browser-resolve",
        load(id: string) {
          return id === BROWSER_ENTRY ? BROWSER_ENTRY_SOURCE : null;
        },
        resolveId(source: string) {
          if (source === BROWSER_ENTRY) return BROWSER_ENTRY;
          if (source.startsWith("#compiled/")) {
            const target = join(COMPILED_ROOT, source.slice("#compiled/".length));
            if (existsSync(target)) return target;
          }
          if (source.startsWith("#")) {
            const target = join(SRC_ROOT, source.slice(1).replace(/\.js$/, ".ts"));
            if (existsSync(target)) return target;
          }
          return null;
        },
      },
    ],
  });
  try {
    const generated = await bundle.generate({ codeSplitting: false, format: "esm" });
    const chunk = generated.output.find((entry) => entry.type === "chunk");
    if (chunk?.code === undefined) {
      throw new Error(
        "Expected Rolldown to emit a single chunk for eve/experimental/runtime browser bundle.",
      );
    }
    return {
      code: chunk.code,
      exports: chunk.exports ?? [],
      imports: chunk.imports ?? [],
    };
  } finally {
    await bundle.close();
  }
}

interface MockModelTurn {
  readonly text?: string;
  readonly toolCall?: {
    readonly id: string;
    readonly name: string;
    readonly input: Record<string, unknown>;
  };
}

interface MockModelRequest {
  readonly prompt: unknown;
  readonly scenario: string;
  readonly tabId: string;
}

interface MockToolRequest {
  readonly input: Record<string, unknown>;
  readonly name: string;
  readonly scenario: string;
  readonly tabId: string;
}

interface ScenarioHandlers {
  onModel: (req: MockModelRequest, signal: AbortSignal) => Promise<MockModelTurn> | MockModelTurn;
  onTool?: (
    req: MockToolRequest,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const HARNESS_HTML = `<!doctype html>
<html>
<body>
<script type="module">
import { createRuntime, defineAgent, indexedDb, sleep } from "/runtime.mjs";

function makeHttpModel(scenario, tabId) {
  return {
    specificationVersion: "v3",
    provider: "browser-chaos",
    modelId: "chaos-http-v3",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("unused");
    },
    async doStream(options) {
      const res = await fetch("/mock-model", {
        body: JSON.stringify({ prompt: options.prompt, scenario, tabId }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: options.abortSignal,
      });
      if (!res.ok) throw new Error("Mock model HTTP error: " + res.status);
      const turn = await res.json();
      const chunks = [];
      if (turn.toolCall) {
        chunks.push({
          input: JSON.stringify(turn.toolCall.input),
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.name,
          type: "tool-call",
        });
      } else {
        chunks.push({ id: "t1", type: "text-start" });
        chunks.push({ delta: turn.text ?? "", id: "t1", type: "text-delta" });
        chunks.push({ id: "t1", type: "text-end" });
      }
      chunks.push({
        finishReason: { raw: "stop", unified: turn.toolCall ? "tool-calls" : "stop" },
        type: "finish",
        usage: {
          inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 8, total: 8 },
          outputTokens: { reasoning: 0, text: 4, total: 4 },
        },
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
      };
    },
  };
}

function makeHttpTool(name, description, scenario, tabId) {
  return {
    description,
    execute: async (input) => {
      const res = await fetch("/mock-tool", {
        body: JSON.stringify({ input: input ?? {}, name, scenario, tabId }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (!res.ok) throw new Error("Mock tool HTTP error: " + res.status);
      return await res.json();
    },
    inputSchema: {
      additionalProperties: true,
      properties: {},
      type: "object",
    },
  };
}

let activeRuntime = null;
const liveStreams = new Map();

window.__chaos = {
  async boot({ dbName, scenario, tabId = "tab1" }) {
    if (activeRuntime !== null) {
      await activeRuntime.close().catch(() => undefined);
    }
    const agent = defineAgent({
      instructions: "Browser chaos test agent.",
      model: makeHttpModel(scenario, tabId),
      modelContextWindowTokens: 128000,
      tools: {
        charge_card: makeHttpTool("charge_card", "Side-effecting charge.", scenario, tabId),
        hold_tool: makeHttpTool("hold_tool", "Holds active lease.", scenario, tabId),
        sleep,
        slow_step: makeHttpTool("slow_step", "Slow multi-step tool.", scenario, tabId),
      },
    });
    activeRuntime = createRuntime({
      agent,
      sessions: indexedDb(dbName),
    });
    return { ok: true, hasWebLocks: typeof navigator?.locks?.request === "function" };
  },

  async startSend(sessionId, message, options) {
    const delivery = await activeRuntime.session(sessionId).send(message, options);
    const key = sessionId + ":" + delivery.deliveryId;
    window.__pendingDeliveries ??= new Map();
    const resultPromise = delivery.result().then(
      (value) => ({ ok: true, value }),
      (error) => ({ error: String(error?.message ?? error), ok: false }),
    );
    window.__pendingDeliveries.set(key, resultPromise);
    return { deliveryId: delivery.deliveryId, key };
  },

  async awaitDelivery(key) {
    const p = window.__pendingDeliveries?.get(key);
    if (!p) throw new Error("Unknown delivery key: " + key);
    return await p;
  },

  async sendAndWait(sessionId, message, options) {
    const startedAt = performance.now();
    try {
      const delivery = await activeRuntime.session(sessionId).send(message, options);
      const result = await delivery.result();
      return {
        elapsedMs: performance.now() - startedAt,
        ok: true,
        reply: result.reply,
        status: result.status,
      };
    } catch (error) {
      return {
        elapsedMs: performance.now() - startedAt,
        error: String(error?.message ?? error),
        ok: false,
      };
    }
  },

  async wakeDueSessions() {
    const startedAt = performance.now();
    const woken = await activeRuntime.wakeDueSessions();
    return { elapsedMs: performance.now() - startedAt, woken };
  },

  async snapshot(sessionId) {
    try {
      const snap = await activeRuntime.session(sessionId).snapshot();
      const latestTurnId = snap.view.session.latestTurnId;
      const latestOutcome = latestTurnId ? snap.view.turns[latestTurnId]?.outcome : undefined;
      const completedTurns = Object.values(snap.view.turns).filter(
        (t) => t.outcome === "completed",
      ).length;
      const textParts = snap.events
        .filter((ev) => ev.type === "content.completed" && typeof ev.data?.value === "string")
        .map((ev) => ev.data.value);
      return {
        completedTurns,
        eventCount: snap.events.length,
        latestOutcome,
        ok: true,
        pendingCount: snap.pending.length,
        textParts,
      };
    } catch (error) {
      return { error: String(error?.message ?? error), ok: false };
    }
  },

  startLiveStream(sessionId, stopAfterSettledCount = 1) {
    const controller = new AbortController();
    const events = [];
    const textParts = [];
    let settledCount = 0;
    const done = (async () => {
      try {
        for await (const event of activeRuntime
          .session(sessionId)
          .stream({ follow: true, signal: controller.signal })) {
          events.push(event.type);
          if (event.type === "content.completed" && typeof event.data?.value === "string") {
            textParts.push(event.data.value);
          }
          if (event.type === "turn.settled") {
            settledCount += 1;
            if (settledCount >= stopAfterSettledCount) {
              controller.abort();
              break;
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      }
      return { events, settledCount, textParts };
    })();
    liveStreams.set(sessionId, { controller, done });
    return { started: true };
  },

  async awaitLiveStream(sessionId) {
    const entry = liveStreams.get(sessionId);
    if (!entry) throw new Error("No live stream for " + sessionId);
    try {
      return await entry.done;
    } finally {
      entry.controller.abort();
      liveStreams.delete(sessionId);
    }
  },

  async readRawIdbRecord(dbName, key) {
    return await new Promise((resolve, reject) => {
      const openReq = indexedDB.open(dbName, 1);
      openReq.onupgradeneeded = () => {
        if (!openReq.result.objectStoreNames.contains("kv")) {
          openReq.result.createObjectStore("kv", { keyPath: "key" });
        }
      };
      openReq.onerror = () => reject(openReq.error);
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction("kv", "readonly");
        const getReq = tx.objectStore("kv").get(key);
        getReq.onerror = () => {
          db.close();
          reject(getReq.error);
        };
        getReq.onsuccess = () => {
          const row = getReq.result;
          db.close();
          resolve(row ? row.value : null);
        };
      };
    });
  },

  async putRawIdbRecords(dbName, entries) {
    return await new Promise((resolve, reject) => {
      const openReq = indexedDB.open(dbName, 1);
      openReq.onupgradeneeded = () => {
        if (!openReq.result.objectStoreNames.contains("kv")) {
          openReq.result.createObjectStore("kv", { keyPath: "key" });
        }
      };
      openReq.onerror = () => reject(openReq.error);
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction("kv", "readwrite");
        const store = tx.objectStore("kv");
        for (const entry of entries) {
          store.put({ key: entry.key, value: entry.value, version: entry.version ?? 1 });
        }
        tx.oncomplete = () => {
          db.close();
          resolve({ written: entries.length });
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
  },

  async close() {
    for (const entry of liveStreams.values()) entry.controller.abort();
    liveStreams.clear();
    if (activeRuntime !== null) {
      await activeRuntime.close();
      activeRuntime = null;
    }
  },
};
</script>
</body>
</html>`;

interface ChaosBridge {
  boot(opts: {
    readonly dbName: string;
    readonly scenario: string;
    readonly tabId?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly hasWebLocks: boolean;
  }>;
  startSend(
    sessionId: string,
    message: string,
    options?: Record<string, unknown>,
  ): Promise<{ readonly deliveryId: string; readonly key: string }>;
  awaitDelivery(
    key: string,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly status: string; readonly reply?: string } }
    | { readonly ok: false; readonly error: string }
  >;
  sendAndWait(
    sessionId: string,
    message: string,
    options?: Record<string, unknown>,
  ): Promise<{
    readonly ok: boolean;
    readonly elapsedMs: number;
    readonly status?: string;
    readonly reply?: string;
    readonly error?: string;
  }>;
  wakeDueSessions(): Promise<{ readonly elapsedMs: number; readonly woken: readonly string[] }>;
  snapshot(sessionId: string): Promise<{
    readonly ok: boolean;
    readonly completedTurns?: number;
    readonly eventCount?: number;
    readonly latestOutcome?: string;
    readonly pendingCount?: number;
    readonly textParts?: readonly string[];
    readonly error?: string;
  }>;
  startLiveStream(sessionId: string, stopAfterSettledCount?: number): { readonly started: boolean };
  awaitLiveStream(sessionId: string): Promise<{
    readonly events: readonly string[];
    readonly settledCount: number;
    readonly textParts: readonly string[];
  }>;
  readRawIdbRecord(dbName: string, key: string): Promise<string | null>;
  putRawIdbRecords(
    dbName: string,
    entries: readonly { readonly key: string; readonly value: string; readonly version?: number }[],
  ): Promise<{ readonly written: number }>;
  close(): Promise<void>;
}

declare const window: { readonly __chaos: ChaosBridge };

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

describe("eve/experimental/runtime browser chaos suite (real Chromium)", () => {
  let browser: Browser;
  let server: Server;
  let baseUrl: string;
  let bundle: RuntimeBrowserBundle;
  const scenarios = new Map<string, ScenarioHandlers>();
  const openResponses = new Set<ServerResponse>();

  beforeAll(async () => {
    bundle = await buildRuntimeBrowserBundle();
    expect(bundle.imports).toEqual([]);

    server = createServer(async (req, res) => {
      openResponses.add(res);
      res.once("close", () => openResponses.delete(res));

      if (req.url === "/runtime.mjs") {
        res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
        res.end(bundle.code);
        return;
      }
      if (req.url === "/" || req.url === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(HARNESS_HTML);
        return;
      }
      if (req.url === "/mock-model" && req.method === "POST") {
        const abort = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) abort.abort();
        });
        try {
          const body = (await readJsonBody(req)) as MockModelRequest;
          const handler = scenarios.get(body.scenario);
          if (handler === undefined) {
            res.writeHead(404).end("Unknown scenario");
            return;
          }
          const turn = await handler.onModel(body, abort.signal);
          if (abort.signal.aborted || res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(turn));
        } catch (error) {
          if (!res.writableEnded) {
            res.writeHead(500).end(String(error));
          }
        }
        return;
      }
      if (req.url === "/mock-tool" && req.method === "POST") {
        const abort = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) abort.abort();
        });
        try {
          const body = (await readJsonBody(req)) as MockToolRequest;
          const handler = scenarios.get(body.scenario);
          if (handler?.onTool === undefined) {
            res.writeHead(404).end("Unknown tool scenario");
            return;
          }
          const out = await handler.onTool(body, abort.signal);
          if (abort.signal.aborted || res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(out));
        } catch (error) {
          if (!res.writableEnded) {
            res.writeHead(500).end(String(error));
          }
        }
        return;
      }
      res.writeHead(404).end("Not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    browser = await chromium.launch();
  }, 60_000);

  afterAll(async () => {
    for (const res of openResponses) res.destroy();
    openResponses.clear();
    await browser?.close();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("recovers mid-roll page.reload() via passive wakeDueSessions() in <2s using Web Locks with zero duplicate tool side effects", async () => {
    const scenario = "reload-wake";
    const dbName = `chaos-${scenario}`;
    let sideEffects = 0;
    let modelCalls = 0;
    const prompts: string[] = [];
    const toolEntered = Promise.withResolvers<void>();

    scenarios.set(scenario, {
      onModel(req) {
        modelCalls += 1;
        prompts.push(JSON.stringify(req.prompt));
        if (modelCalls === 1) {
          return {
            toolCall: { id: "pay-wake-1", input: { orderId: "ORD-1" }, name: "charge_card" },
          };
        }
        return { text: "Recovered passively after reload." };
      },
      onTool(_req, signal) {
        sideEffects += 1;
        toolEntered.resolve();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
        });
      },
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = collectPageErrors(page);
      await page.goto(baseUrl);
      const booted = await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-before",
      });
      expect(booted.hasWebLocks).toBe(true);

      await page.evaluate(() => window.__chaos.startSend("sess-reload-wake", "Charge ORD-1"));
      await toolEntered.promise;
      expect(sideEffects).toBe(1);

      await page.reload();
      await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-after",
      });

      const wake = await page.evaluate(() => window.__chaos.wakeDueSessions());
      expect(wake.woken).toEqual(["sess-reload-wake"]);
      // @timing-ok: recovery-latency ceiling in a live browser; the wake path completes in milliseconds, so this only catches a hang
      expect(wake.elapsedMs).toBeLessThan(2_000);
      expect(sideEffects).toBe(1);

      const snap = await page.evaluate(() => window.__chaos.snapshot("sess-reload-wake"));
      expect(snap.ok).toBe(true);
      expect(snap.latestOutcome).toBe("completed");
      expect(snap.textParts).toContain("Recovered passively after reload.");
      expect(prompts[1]).toContain(
        "The step running this call was interrupted. The call may or may not have taken effect.",
      );
      expect(errors).toEqual([]);

      await page.evaluate(() => window.__chaos.close());
    } finally {
      scenarios.delete(scenario);
      await context.close();
    }
  });

  it("recovers mid-roll page.reload() via immediate follow-up send() in <2s using Web Locks with zero duplicate tool side effects", async () => {
    const scenario = "reload-send";
    const dbName = `chaos-${scenario}`;
    let sideEffects = 0;
    let modelCalls = 0;
    const prompts: string[] = [];
    const toolEntered = Promise.withResolvers<void>();

    scenarios.set(scenario, {
      onModel(req) {
        modelCalls += 1;
        prompts.push(JSON.stringify(req.prompt));
        if (modelCalls === 1) {
          return {
            toolCall: { id: "pay-send-1", input: { orderId: "ORD-2" }, name: "charge_card" },
          };
        }
        return { text: "Answered follow-up right after reload." };
      },
      onTool(_req, signal) {
        sideEffects += 1;
        toolEntered.resolve();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
        });
      },
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = collectPageErrors(page);
      await page.goto(baseUrl);
      await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-before",
      });

      await page.evaluate(() => window.__chaos.startSend("sess-reload-send", "Charge ORD-2"));
      await toolEntered.promise;
      expect(sideEffects).toBe(1);

      await page.reload();
      await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-after",
      });

      const followUp = await page.evaluate(() =>
        window.__chaos.sendAndWait("sess-reload-send", "Are you back after reload?"),
      );
      expect(followUp.ok).toBe(true);
      expect(followUp.status).toBe("completed");
      expect(followUp.reply).toBe("Answered follow-up right after reload.");
      // @timing-ok: recovery-latency ceiling in a live browser; a follow-up after reload answers in milliseconds
      expect(followUp.elapsedMs).toBeLessThan(2_000);
      expect(sideEffects).toBe(1);
      expect(prompts[1]).toContain(
        "The step running this call was interrupted. The call may or may not have taken effect.",
      );
      expect(prompts[1]).toContain("Are you back after reload?");
      expect(errors).toEqual([]);

      await page.evaluate(() => window.__chaos.close());
    } finally {
      scenarios.delete(scenario);
      await context.close();
    }
  });

  it("completes concurrent multi-step sessions in one tab with zero scope throws or hangs", async () => {
    const scenario = "concurrent-sessions";
    const dbName = `chaos-${scenario}`;
    const stepOrder: string[] = [];
    const s1Entered = Promise.withResolvers<void>();
    const releaseS1 = Promise.withResolvers<void>();
    let s1Calls = 0;

    scenarios.set(scenario, {
      onModel(req) {
        const text = JSON.stringify(req.prompt);
        if (text.includes("SESSION_TWO")) {
          stepOrder.push("s2:model");
          return { text: "Session 2 finished cleanly." };
        }
        s1Calls += 1;
        if (s1Calls === 1) {
          stepOrder.push("s1:step1");
          return { toolCall: { id: "conc-slow-1", input: {}, name: "slow_step" } };
        }
        stepOrder.push("s1:step2");
        return { text: "Session 1 finished cleanly." };
      },
      async onTool() {
        s1Entered.resolve();
        await releaseS1.promise;
        return { ok: true };
      },
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = collectPageErrors(page);
      await page.goto(baseUrl);
      await page.evaluate((opts) => window.__chaos.boot(opts), { dbName, scenario });

      const d1 = await page.evaluate(() => window.__chaos.startSend("sess-conc-1", "SESSION_ONE"));
      await s1Entered.promise;

      const d2 = await page.evaluate(() => window.__chaos.startSend("sess-conc-2", "SESSION_TWO"));
      releaseS1.resolve();

      const [r1, r2] = await page.evaluate(
        ([k1, k2]) =>
          Promise.all([window.__chaos.awaitDelivery(k1), window.__chaos.awaitDelivery(k2)]),
        [d1.key, d2.key] as const,
      );

      expect(r1).toMatchObject({
        ok: true,
        value: { reply: "Session 1 finished cleanly.", status: "completed" },
      });
      expect(r2).toMatchObject({
        ok: true,
        value: { reply: "Session 2 finished cleanly.", status: "completed" },
      });
      expect(stepOrder).toEqual(["s1:step1", "s2:model", "s1:step2"]);
      expect(errors).toEqual([]);

      await page.evaluate(() => window.__chaos.close());
    } finally {
      releaseS1.resolve();
      scenarios.delete(scenario);
      await context.close();
    }
  });

  it("runs a background-woken unfinished session and a new foreground session concurrently without errors or starvation", async () => {
    const scenario = "bg-wake-plus-fg";
    const dbName = `chaos-${scenario}`;
    const bgToolEntered = Promise.withResolvers<void>();
    const holderEntered = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();
    const executionOrder: string[] = [];
    let bgModelCalls = 0;
    let holderModelCalls = 0;

    scenarios.set(scenario, {
      onModel(req) {
        const text = JSON.stringify(req.prompt);
        if (text.includes("BG_UNFINISHED")) {
          bgModelCalls += 1;
          if (bgModelCalls === 1) {
            return { toolCall: { id: "bg-pay-1", input: {}, name: "charge_card" } };
          }
          executionOrder.push("background");
          return { text: "Background unfinished session resumed." };
        }
        if (text.includes("HOLDER_TURN")) {
          holderModelCalls += 1;
          if (holderModelCalls === 1) {
            return { toolCall: { id: "hold-bg-1", input: {}, name: "hold_tool" } };
          }
          return { text: "Holder done." };
        }
        executionOrder.push("foreground");
        return { text: "Fresh foreground session answered." };
      },
      onTool(req, signal) {
        if (req.name === "charge_card") {
          bgToolEntered.resolve();
          return new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
          });
        }
        executionOrder.push("holder");
        holderEntered.resolve();
        return releaseHolder.promise.then(() => ({ held: true }));
      },
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = collectPageErrors(page);
      await page.goto(baseUrl);
      await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-before",
      });

      await page.evaluate(() => window.__chaos.startSend("sess-bg-unfinished", "BG_UNFINISHED"));
      await bgToolEntered.promise;

      await page.reload();
      await page.evaluate((opts) => window.__chaos.boot(opts), {
        dbName,
        scenario,
        tabId: "tab-after",
      });

      const holderDelivery = await page.evaluate(() =>
        window.__chaos.startSend("sess-holder", "HOLDER_TURN"),
      );
      await holderEntered.promise;

      const wakePromise = page.evaluate(() => window.__chaos.wakeDueSessions());
      await page.waitForFunction(
        async (db: string) => {
          const raw = await window.__chaos.readRawIdbRecord(db, "session:sess-bg-unfinished");
          if (!raw) return false;
          return (JSON.parse(raw) as { readonly fence: number }).fence >= 2;
        },
        dbName,
        { timeout: 5_000 },
      );

      const fgDelivery = await page.evaluate(() =>
        window.__chaos.startSend("sess-fg-fresh", "NEW_FOREGROUND"),
      );
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 25)));
      releaseHolder.resolve();

      const [wake, fgRes, holderRes] = await Promise.all([
        wakePromise,
        page.evaluate((key) => window.__chaos.awaitDelivery(key), fgDelivery.key),
        page.evaluate((key) => window.__chaos.awaitDelivery(key), holderDelivery.key),
      ]);

      expect(holderRes).toMatchObject({ ok: true, value: { status: "completed" } });
      expect(wake.woken).toEqual(["sess-bg-unfinished"]);
      expect(fgRes).toMatchObject({
        ok: true,
        value: {
          reply: "Fresh foreground session answered.",
          status: "completed",
        },
      });
      expect(executionOrder.indexOf("foreground")).toBeLessThan(
        executionOrder.indexOf("background"),
      );

      const bgSnap = await page.evaluate(() => window.__chaos.snapshot("sess-bg-unfinished"));
      expect(bgSnap.latestOutcome).toBe("completed");
      expect(bgSnap.textParts).toContain("Background unfinished session resumed.");
      expect(errors).toEqual([]);

      await page.evaluate(() => window.__chaos.close());
    } finally {
      releaseHolder.resolve();
      scenarios.delete(scenario);
      await context.close();
    }
  });

  it("syncs 2 tabs live over BroadcastChannel while respecting Tab 1 live Web Lock", async () => {
    const scenario = "two-tabs-sync";
    const dbName = `chaos-${scenario}`;
    const holdEntered = Promise.withResolvers<void>();
    const releaseHold = Promise.withResolvers<void>();
    const modelCallTabs: string[] = [];
    let callIndex = 0;

    scenarios.set(scenario, {
      onModel(req) {
        modelCallTabs.push(req.tabId);
        callIndex += 1;
        if (callIndex === 1) {
          return { toolCall: { id: "two-tab-hold", input: {}, name: "hold_tool" } };
        }
        if (callIndex === 2) {
          return { text: "Tab 1 turn finished." };
        }
        return { text: "Tab 1 answered Tab 2 queued message." };
      },
      async onTool() {
        holdEntered.resolve();
        await releaseHold.promise;
        return { ok: true };
      },
    });

    const context = await browser.newContext();
    try {
      const tab1 = await context.newPage();
      const tab2 = await context.newPage();
      const errors1 = collectPageErrors(tab1);
      const errors2 = collectPageErrors(tab2);

      await Promise.all([tab1.goto(baseUrl), tab2.goto(baseUrl)]);
      await Promise.all([
        tab1.evaluate((opts) => window.__chaos.boot(opts), { dbName, scenario, tabId: "tab1" }),
        tab2.evaluate((opts) => window.__chaos.boot(opts), { dbName, scenario, tabId: "tab2" }),
      ]);

      const d1 = await tab1.evaluate(() =>
        window.__chaos.startSend("sess-shared-tabs", "Start on Tab 1"),
      );
      await holdEntered.promise;

      const tab2Wake = await tab2.evaluate(() => window.__chaos.wakeDueSessions());
      expect(tab2Wake.woken).toEqual([]);

      const rawBeforeRelease = await tab2.evaluate(
        ([db, key]) => window.__chaos.readRawIdbRecord(db, key),
        [dbName, "session:sess-shared-tabs"] as const,
      );
      expect(rawBeforeRelease).not.toBeNull();
      const parsedBefore = JSON.parse(rawBeforeRelease!) as {
        readonly fence: number;
        readonly ownerId?: string;
      };
      expect(parsedBefore.fence).toBe(1);
      expect(parsedBefore.ownerId?.startsWith("tab:")).toBe(true);

      await tab2.evaluate(() => window.__chaos.startLiveStream("sess-shared-tabs", 2));
      const d2 = await tab2.evaluate(() =>
        window.__chaos.startSend("sess-shared-tabs", "Queued from Tab 2", { turnPolicy: "queue" }),
      );

      expect(modelCallTabs).toEqual(["tab1"]);

      releaseHold.resolve();

      const [r1, r2, liveStream] = await Promise.all([
        tab1.evaluate((key) => window.__chaos.awaitDelivery(key), d1.key),
        tab2.evaluate((key) => window.__chaos.awaitDelivery(key), d2.key),
        tab2.evaluate(() => window.__chaos.awaitLiveStream("sess-shared-tabs")),
      ]);

      expect(r1).toMatchObject({
        ok: true,
        value: { reply: "Tab 1 turn finished.", status: "completed" },
      });
      expect(r2).toMatchObject({
        ok: true,
        value: { reply: "Tab 1 answered Tab 2 queued message.", status: "completed" },
      });
      expect(liveStream.settledCount).toBe(2);
      expect(liveStream.textParts).toContain("Tab 1 turn finished.");
      expect(liveStream.textParts).toContain("Tab 1 answered Tab 2 queued message.");
      expect(modelCallTabs).toEqual(["tab1", "tab1", "tab1"]);
      expect(errors1).toEqual([]);
      expect(errors2).toEqual([]);

      await Promise.all([
        tab1.evaluate(() => window.__chaos.close()),
        tab2.evaluate(() => window.__chaos.close()),
      ]);
    } finally {
      releaseHold.resolve();
      scenarios.delete(scenario);
      await context.close();
    }
  });

  it("handles corrupted IndexedDB session records with clean errors, no hangs, and working fresh sessions", async () => {
    const scenario = "corrupt-idb";
    const dbName = `chaos-${scenario}`;
    let healthyDueCalls = 0;

    scenarios.set(scenario, {
      onModel(req) {
        const text = JSON.stringify(req.prompt);
        if (text.includes("HEALTHY_DUE")) {
          healthyDueCalls += 1;
          if (healthyDueCalls === 1) {
            return { toolCall: { id: "due-slp-1", input: { seconds: 0.05 }, name: "sleep" } };
          }
          return { text: "Healthy due session woke despite sibling corruption." };
        }
        return { text: "Fresh session still works cleanly." };
      },
    });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const errors = collectPageErrors(page);
      await page.goto(baseUrl);
      await page.evaluate((opts) => window.__chaos.boot(opts), { dbName, scenario });

      const healthyDueDelivery = await page.evaluate(() =>
        window.__chaos.startSend("healthy-due", "HEALTHY_DUE"),
      );
      await page.waitForFunction(
        async (db: string) => {
          const raw = await window.__chaos.readRawIdbRecord(db, "session:healthy-due");
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { readonly wakeAt?: number; readonly ownerId?: string };
          return parsed.wakeAt !== undefined && parsed.ownerId === undefined;
        },
        dbName,
        { timeout: 5_000 },
      );

      await page.evaluate(
        (db) =>
          window.__chaos.putRawIdbRecords(db, [
            { key: "session:corrupt-json", value: "{not valid json" },
            { key: "alarm:corrupt-json:1", value: JSON.stringify({ wakeAt: 0 }) },
            {
              key: "session:corrupt-schema",
              value: JSON.stringify({ schemaVersion: 999, sessionId: "corrupt-schema" }),
            },
            { key: "alarm:corrupt-schema:1", value: JSON.stringify({ wakeAt: 0 }) },
          ]),
        dbName,
      );

      const corruptJsonSend = await page.evaluate(() =>
        window.__chaos.sendAndWait("corrupt-json", "Try broken json"),
      );
      expect(corruptJsonSend.ok).toBe(false);
      // @timing-ok: failure-latency ceiling in a live browser; rejecting corrupt state is immediate
      expect(corruptJsonSend.elapsedMs).toBeLessThan(2_000);

      const corruptSchemaSend = await page.evaluate(() =>
        window.__chaos.sendAndWait("corrupt-schema", "Try broken schema"),
      );
      expect(corruptSchemaSend.ok).toBe(false);
      expect(corruptSchemaSend.error).toContain("schemaVersion");
      // @timing-ok: failure-latency ceiling in a live browser; rejecting a bad schema is immediate
      expect(corruptSchemaSend.elapsedMs).toBeLessThan(2_000);

      const corruptSnap = await page.evaluate(() => window.__chaos.snapshot("corrupt-json"));
      expect(corruptSnap.ok).toBe(false);

      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 75)));
      const wake = await page.evaluate(() => window.__chaos.wakeDueSessions());
      expect(wake.woken).toEqual(["healthy-due"]);
      // @timing-ok: recovery-latency ceiling in a live browser after corrupt-state cleanup; the wake path is immediate
      expect(wake.elapsedMs).toBeLessThan(2_000);

      const healthyDueRes = await page.evaluate(
        (key) => window.__chaos.awaitDelivery(key),
        healthyDueDelivery.key,
      );
      expect(healthyDueRes).toMatchObject({
        ok: true,
        value: {
          reply: "Healthy due session woke despite sibling corruption.",
          status: "completed",
        },
      });

      const fresh = await page.evaluate(() =>
        window.__chaos.sendAndWait("fresh-healthy", "Verify healthy session"),
      );
      expect(fresh).toMatchObject({
        ok: true,
        reply: "Fresh session still works cleanly.",
        status: "completed",
      });
      expect(errors).toEqual([]);

      await page.evaluate(() => window.__chaos.close());
    } finally {
      scenarios.delete(scenario);
      await context.close();
    }
  });
});
