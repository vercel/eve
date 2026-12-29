import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { Activity, createElement } from "react";
import { act, create as createRenderer } from "react-test-renderer";
import { createEffect, createRoot, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";

import { Client } from "#client/client.js";
import type { ConversationState } from "#client/conversation-state.js";
import { testTurnFacts } from "#testing/events.js";
import {
  EVE_MESSAGE_STREAM_VERSION,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";
import {
  EVE_OBSERVATION_KEY_HEADER,
  localObservationKey,
} from "#protocol/descendant-observation.js";
import {
  useEveAgent as useReactAgent,
  type UseEveAgentOptions,
  type UseEveAgentReturn,
} from "#client/frameworks/react/use-eve-agent.js";
import { useEveAgent as useSolidAgent } from "#client/frameworks/solid/use-eve-agent.js";
import { useEveAgent as useSvelteAgent } from "#client/frameworks/svelte/use-eve-agent.js";
import { useEveAgent as useVueAgent } from "#client/frameworks/vue/use-eve-agent.js";

const SOLID_DIST = join(
  dirname(createRequire(import.meta.url).resolve("solid-js/package.json")),
  "dist",
);

async function loadSolidBuild(file: "server.js" | "server.dev.js" | "solid.js" | "solid.dev.js") {
  vi.resetModules();
  vi.doMock("solid-js", () => import(join(SOLID_DIST, file)));
  const solid = await import("solid-js");
  const { useEveAgent } = await import("#client/frameworks/solid/use-eve-agent.js");
  vi.doUnmock("solid-js");
  expect("createDeepProxy" in solid).toBe(file.startsWith("server"));
  expect(solid.DEV !== undefined).toBe(file.endsWith(".dev.js"));
  return { solid, useEveAgent };
}
const mounts: Array<() => void> = [];
vi.mock("svelte", () => ({
  onMount: (callback: () => () => void) => void mounts.push(callback()),
}));

afterEach(() => {
  mounts.splice(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function agent() {
  const log: string[] = [];
  const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let deliveries = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const url = new URL(
      String(request instanceof Request ? request.url : request),
      "https://eve.test",
    );
    if ((init?.method ?? "GET") === "POST")
      return Response.json(
        { deliveryId: `d_${deliveries++}`, sessionId: "session_1", status: "accepted" },
        { status: 202 },
      );
    const start = Number(url.searchParams.get("startIndex") ?? "0");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(log.slice(start).join("")));
          open.add(controller);
          init?.signal?.addEventListener("abort", () => {
            open.delete(controller);
            controller.error(init.signal?.reason);
          });
        },
      }),
      {
        headers: {
          [EVE_STREAM_TAIL_INDEX_HEADER]: String(log.length - 1),
          [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        },
      },
    );
  });
  return {
    append(events: readonly SessionEvent[]) {
      const lines = events.flatMap((event) =>
        linesOf([event], "2026-10-10T00:00:00.000Z").map((line) => `${JSON.stringify(line)}\n`),
      );
      log.push(...lines);
      for (const controller of open) controller.enqueue(encoder.encode(lines.join("")));
    },
    get reading() {
      return open.size;
    },
  };
}

type Rendered = Pick<ConversationState, "messages"> & { error?: Error };

interface Mounted {
  readonly data: () => Rendered | undefined;
  readonly send: (message: string) => Promise<unknown>;
  readonly finished: ReturnType<typeof vi.fn>;
  readonly dispose: () => void;
}

const bindings: Record<string, (options?: UseEveAgentOptions) => Mounted> = {
  react(options = { baseUrl: "https://eve.test" }) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const finished = vi.fn();
    let helpers: UseEveAgentReturn | undefined;
    function Probe() {
      helpers = useReactAgent({ ...options, onFinish: finished });
      return null;
    }
    let renderer: ReturnType<typeof createRenderer> | undefined;
    void act(() => {
      renderer = createRenderer(createElement(Probe));
    });
    return {
      data: () => helpers,
      dispose: () => void act(() => renderer?.unmount()),
      finished,
      send: async (message) => {
        let failure: unknown;
        await act(async () => {
          try {
            await helpers!.send(message);
          } catch (error) {
            failure = error;
          }
        });
        if (failure !== undefined) throw failure;
      },
    };
  },
  vue(options = { baseUrl: "https://eve.test" }) {
    vi.stubGlobal("window", {});
    const finished = vi.fn();
    const scope = effectScope();
    const binding = scope.run(() => useVueAgent({ ...options, onFinish: finished }))!;
    return {
      data: () => ({ messages: binding.messages.value, error: binding.error.value }),
      dispose: () => scope.stop(),
      finished,
      send: (message) => binding.send(message),
    };
  },
  solid(options = { baseUrl: "https://eve.test" }) {
    const finished = vi.fn();
    let rendered: Rendered = { messages: [] };
    const { binding, dispose } = createRoot((dispose) => {
      const binding = useSolidAgent({ ...options, onFinish: finished });
      createEffect(
        () => ({ messages: binding.messages(), error: binding.error() }),
        (data) => {
          rendered = data;
        },
      );
      return { binding, dispose };
    });
    return {
      data: () => {
        flush();
        return rendered;
      },
      dispose,
      finished,
      send: (message) => binding.send(message),
    };
  },
  svelte(options = { baseUrl: "https://eve.test" }) {
    vi.stubGlobal("window", {});
    const finished = vi.fn();
    const binding = useSvelteAgent({ ...options, onFinish: finished });
    return {
      data: () => undefined,
      dispose: () => mounts.forEach((cleanup) => cleanup()),
      finished,
      send: (message) => binding.send(message),
    };
  },
};

async function flushMount() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("the framework bindings", () => {
  it.each(Object.keys(bindings))(
    "%s routes prepared sends and their stream to the named agent with credentials",
    async (name) => {
      agent();
      let selected = "amber";
      const binding = bindings[name]!({
        agent: "support",
        credentials: "include",
        prepareSend: (input) => ({ ...input, clientContext: { selected } }),
      });
      try {
        selected = "violet";
        await binding.send("Which color?");
        await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls).toHaveLength(2));
        const [post, stream] = vi.mocked(fetch).mock.calls;
        expect(String(post![0])).toBe("/eve/support/v1/session");
        expect(JSON.parse(String(post![1]?.body))).toMatchObject({
          message: "Which color?",
          clientContext: { selected: "violet" },
        });
        expect(String(stream![0])).toMatch(/^\/eve\/support\/v1\/session\/session_1\/stream\?/);
        expect(post![1]?.credentials).toBe("include");
        expect(stream![1]?.credentials).toBe("include");
      } finally {
        binding.dispose();
      }
    },
  );

  describe.each(Object.keys(bindings))("%s mount prewarm", (name) => {
    it.each([undefined, false, true])("honors prewarm=%s before any send", async (prewarm) => {
      vi.useFakeTimers();
      agent();
      const binding = bindings[name]!({
        baseUrl: "https://eve.test",
        credentials: "include",
        prewarm,
      });
      try {
        await flushMount();
        expect(fetch).toHaveBeenCalledTimes(prewarm === true ? 2 : 0);
        if (prewarm) {
          const [post, stream] = vi.mocked(fetch).mock.calls;
          expect(post![1]?.credentials).toBe("include");
          expect(stream![1]?.credentials).toBe("include");
          expect(post![1]?.method).toBe("POST");
          expect(post![1]?.body).toBeUndefined();
        }
      } finally {
        binding.dispose();
      }
    });

    it("passes followWhile to prewarm and receipt following", async () => {
      vi.useFakeTimers();
      const server = agent();
      const binding = bindings[name]!({
        baseUrl: "https://eve.test",
        prewarm: true,
        followWhile: () => false,
      });
      try {
        await flushMount();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(server.reading).toBe(0);
        await binding.send("Weather?");
        await flushMount();
        expect(server.reading).toBe(1);
        server.append(testTurnFacts(0, "Sunny.", ["d_1"]));
        await flushMount();
        expect(binding.finished).toHaveBeenCalledTimes(1);
        expect(server.reading).toBe(0);
      } finally {
        binding.dispose();
      }
    });
  });

  it.each(Object.keys(bindings))("%s forwards send failures to onError", async (name) => {
    agent();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "offline" }, { status: 500 }));
    const onError = vi.fn();
    const binding = bindings[name]!({ baseUrl: "https://eve.test", onError });
    try {
      await expect(binding.send("Weather?")).rejects.toThrow();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toBeInstanceOf(Error);
      const data = binding.data();
      if (data) {
        expect(data.error).toBeInstanceOf(Error);
        expect(data.messages[0]?.metadata).toMatchObject({ optimistic: true, status: "failed" });
      }
    } finally {
      binding.dispose();
    }
  });

  it.each(["react", "vue", "solid"])("%s can disable optimistic projection", async (name) => {
    agent();
    const binding = bindings[name]!({ baseUrl: "https://eve.test", optimistic: false });
    try {
      await binding.send("Weather?");
      expect(binding.data()?.messages).toEqual([]);
    } finally {
      binding.dispose();
    }
  });

  it.each(Object.keys(bindings))(
    "%s shows a sent message's reply, and stops reading the session once disposed",
    async (name) => {
      vi.useFakeTimers();
      const server = agent();
      const binding = bindings[name]!();
      try {
        await flushMount();
        await binding.send("Weather?");
        await flushMount();
        expect(server.reading).toBe(1);
        server.append(testTurnFacts(0, "Sunny.", ["d_0"]));
        await flushMount();
        expect(binding.finished).toHaveBeenCalledTimes(1);
        const data = binding.data();
        if (data !== undefined)
          expect(data.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
        expect(server.reading).toBe(1);

        await binding.send("And tomorrow?");
        server.append(testTurnFacts(1, "Rainy.", ["d_1"]).slice(0, 4));
        await flushMount();
        expect(server.reading).toBe(1);
      } finally {
        binding.dispose();
      }
      await flushMount();
      expect(server.reading).toBe(0);
      server.append(testTurnFacts(1, "Rainy.", ["d_1"]).slice(4));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(binding.finished).toHaveBeenCalledTimes(1);
      expect(
        vi
          .mocked(fetch)
          .mock.calls.map(([request, init]) => [
            String(request).split("?")[0],
            init?.method ?? "GET",
          ]),
      ).toEqual([
        ["https://eve.test/eve/v1/session", "POST"],
        ["https://eve.test/eve/v1/session/session_1/stream", "GET"],
        ["https://eve.test/eve/v1/session/session_1", "POST"],
      ]);
    },
  );

  it.each(Object.keys(bindings))(
    "%s uses the configured fetch option without calling globalThis.fetch",
    async (name) => {
      const globalFetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("globalThis.fetch must not be called"));
      const customFetch = vi.fn<typeof fetch>(async (_request, init) => {
        if ((init?.method ?? "GET") === "POST") {
          return Response.json(
            { deliveryId: "d_0", sessionId: "session_custom", status: "accepted" },
            { status: 202 },
          );
        }
        return new Response(
          linesOf(testTurnFacts(0, "From custom fetch.", ["d_0"]), "2026-10-10T00:00:00.000Z")
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(""),
          {
            headers: {
              [EVE_STREAM_TAIL_INDEX_HEADER]: "0",
              [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            },
          },
        );
      });

      const binding = bindings[name]!({
        baseUrl: "https://eve.test",
        fetch: customFetch,
      });
      try {
        await binding.send("Hello custom fetch");
        await vi.waitFor(() => expect(binding.finished).toHaveBeenCalledTimes(1));
        expect(globalFetch).not.toHaveBeenCalled();
        expect(customFetch).toHaveBeenCalled();
      } finally {
        binding.dispose();
      }
    },
  );
});

describe("the React binding", () => {
  it("retains recursive followers across inline-policy renders, retries a silent disconnect, and cleans up", async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const at = "2026-10-10T00:00:00.000Z";
    const initialEvents = linesOf(
      [
        {
          type: "child.opened",
          data: {
            sessionId: "child",
            name: "reviewer",
            owner: { callId: "workflow" },
            stream: "/ignored",
          },
        },
      ],
      at,
    ).flatMap((line, position) => eventsOfLine(line, position, at));
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const log = [...linesOf([{ type: "session.started", data: {} }], at)];
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      signals.push(init?.signal);
      const cursor = Number(url.searchParams.get("startIndex") ?? 0);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            controller.enqueue(
              new TextEncoder().encode(
                log
                  .slice(cursor)
                  .map((line) => JSON.stringify(line) + "\n")
                  .join(""),
              ),
            );
          },
        }),
        {
          headers: {
            [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            [EVE_STREAM_TAIL_INDEX_HEADER]: "1",
            [EVE_OBSERVATION_KEY_HEADER]: localObservationKey("child"),
          },
        },
      );
    });
    let helpers: UseEveAgentReturn | undefined;
    const finished = vi.fn();
    function Probe({ render }: { render: number }) {
      void render;
      helpers = useReactAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "root", streamIndex: 0 },
        initialEvents,
        followAgents: () => true,
        onFinish: finished,
      });
      return null;
    }
    let renderer: ReturnType<typeof createRenderer> | undefined;
    try {
      await act(async () => {
        renderer = createRenderer(createElement(Probe, { render: 1 }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => renderer?.update(createElement(Probe, { render: 2 })));
      expect(request).toHaveBeenCalledTimes(1);
      expect(helpers?.agents.child?.observation).toMatchObject({
        status: "following",
        caughtUp: false,
      });
      controllers[0]!.close();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(helpers?.agents.child?.observation).toMatchObject({
        status: "interrupted",
        caughtUp: false,
      });
      log.push(...linesOf(testTurnFacts(0, "Reviewed.", ["review"]), at));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(helpers?.agents.child?.observation).toMatchObject({
        status: "caught-up",
        caughtUp: true,
        position: 2,
      });
      expect(finished).not.toHaveBeenCalled();
    } finally {
      await act(async () => renderer?.unmount());
    }
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    const count = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(count);
  });

  it("prepares its restored session when prewarm turns on, without replacing it", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    agent();
    const serve = vi.mocked(fetch).getMockImplementation()!;
    const preparations: string[] = [];
    vi.mocked(fetch).mockImplementation(async (request, init) => {
      if (init?.method === "POST" && init.body === undefined) {
        preparations.push(String(request));
        return Response.json({ ok: true, status: "ready" });
      }
      return await serve(request, init);
    });
    let helpers: UseEveAgentReturn | undefined;
    function Probe({ prewarm }: { readonly prewarm: boolean }) {
      helpers = useReactAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        prewarm,
      });
      return null;
    }
    let renderer: ReturnType<typeof createRenderer> | undefined;
    await act(async () => {
      renderer = createRenderer(createElement(Probe, { prewarm: false }));
    });
    expect(preparations).toEqual([]);

    await act(async () => renderer?.update(createElement(Probe, { prewarm: true })));
    await vi.waitFor(() =>
      expect(preparations).toEqual(["https://eve.test/eve/v1/session/session_1"]),
    );
    expect(helpers?.session?.sessionId).toBe("session_1");
    await act(async () => renderer?.unmount());
  });

  it("uses the latest fetch function across renders without discarding the session", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("globalThis.fetch must not be called"));
    let deliveries = 0;
    const makeFetch = (label: string) =>
      vi.fn<typeof fetch>(async (_request, init) => {
        if ((init?.method ?? "GET") === "POST") {
          const deliveryId = `d_${deliveries++}`;
          return Response.json({ deliveryId, sessionId: "session_1" }, { status: 202 });
        }
        const turnIndex = Math.max(0, deliveries - 1);
        return new Response(
          linesOf(
            testTurnFacts(turnIndex, `Reply from ${label}.`, [`d_${turnIndex}`]),
            "2026-10-10T00:00:00.000Z",
          )
            .map((line) => `${JSON.stringify(line)}\n`)
            .join(""),
          {
            headers: {
              [EVE_STREAM_TAIL_INDEX_HEADER]: String(turnIndex),
              [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            },
          },
        );
      });

    const fetchA = makeFetch("A");
    const fetchB = makeFetch("B");
    let helpers: UseEveAgentReturn | undefined;
    function Probe({ customFetch }: { readonly customFetch: typeof fetch }) {
      helpers = useReactAgent({
        baseUrl: "https://eve.test",
        fetch: customFetch,
        followWhile: () => false,
      });
      return null;
    }

    let renderer: ReturnType<typeof createRenderer> | undefined;
    await act(async () => {
      renderer = createRenderer(createElement(Probe, { customFetch: fetchA }));
    });
    try {
      await act(async () => {
        await helpers!.send("First");
      });
      expect(fetchA).toHaveBeenCalled();
      expect(fetchB).not.toHaveBeenCalled();
      expect(helpers?.session?.sessionId).toBe("session_1");

      await act(async () => {
        renderer?.update(createElement(Probe, { customFetch: fetchB }));
      });
      await act(async () => {
        await helpers!.send("Second");
      });
      expect(fetchB).toHaveBeenCalled();
      expect(helpers?.session?.sessionId).toBe("session_1");
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await act(async () => renderer?.unmount());
    }
  });

  it("retries initial mount resume when a React Activity hides during catch-up and reveals", async () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const at = "2026-10-10T00:00:00.000Z";
    const savedLines = linesOf(
      testTurnFacts(0, "Restored after Activity reveal.", ["d_saved"]),
      at,
    );
    const encoder = new TextEncoder();
    const signals: (AbortSignal | null | undefined)[] = [];
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      signals.push(init?.signal);
      const attempt = signals.length;
      if (attempt === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                controller.error(init.signal?.reason);
              });
            },
          }),
          {
            headers: {
              [EVE_STREAM_TAIL_INDEX_HEADER]: String(savedLines.length - 1),
              [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
            },
          },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(savedLines.map((line) => `${JSON.stringify(line)}\n`).join("")),
            );
            init?.signal?.addEventListener("abort", () => {
              controller.error(init.signal?.reason);
            });
          },
        }),
        {
          headers: {
            [EVE_STREAM_TAIL_INDEX_HEADER]: String(savedLines.length - 1),
            [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
          },
        },
      );
    });

    let helpers: UseEveAgentReturn | undefined;
    function Probe() {
      helpers = useReactAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        followWhile: () => false,
        resume: true,
      });
      return null;
    }

    let renderer: ReturnType<typeof createRenderer> | undefined;
    try {
      await act(async () => {
        renderer = createRenderer(
          createElement(Activity, { mode: "visible", children: createElement(Probe) }),
        );
      });
      await flushMount();
      expect(request).toHaveBeenCalledTimes(1);
      expect(helpers?.status).toBe("resuming");
      expect(helpers?.messages).toEqual([]);

      await act(async () => {
        renderer?.update(
          createElement(Activity, { mode: "hidden", children: createElement(Probe) }),
        );
      });
      await flushMount();
      expect(signals[0]?.aborted).toBe(true);

      await act(async () => {
        renderer?.update(
          createElement(Activity, { mode: "visible", children: createElement(Probe) }),
        );
      });
      await flushMount();
      expect(request).toHaveBeenCalledTimes(2);
      expect(helpers?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      expect(helpers?.status).toBe("idle");
    } finally {
      await act(async () => renderer?.unmount());
    }
  });
});

describe("the Solid binding", () => {
  it("resumes an attached session once mounted, and stops when disposed", async () => {
    const server = agent();
    const { dispose } = createRoot((dispose) => {
      useSolidAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        resume: true,
      });
      return { dispose };
    });

    await vi.waitFor(() => expect(server.reading).toBe(1));
    dispose();
    await vi.waitFor(() => expect(server.reading).toBe(0));
  });

  it("shows a message sent before the component settles", () => {
    agent();
    let rendered: readonly string[] = [];
    const { dispose } = createRoot((dispose) => {
      const binding = useSolidAgent({ baseUrl: "https://eve.test" });
      void binding.send("Weather?").catch(() => {});
      createEffect(binding.messages, (messages) => {
        rendered = messages.map((message) => message.role);
      });
      return { dispose };
    });

    flush();
    expect(rendered).toEqual(["user"]);
    dispose();
  });

  it.each(["send", "resume"] as const)(
    "stops reading the session when disposed before settling, after %s()",
    async (method) => {
      const server = agent();
      const dispose = createRoot((dispose) => {
        const binding = useSolidAgent({
          baseUrl: "https://eve.test",
          initialSession: { sessionId: "session_1", streamIndex: 0 },
        });
        void (method === "send" ? binding.send("Weather?") : binding.resume()).catch(() => {});
        return dispose;
      });
      dispose();

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(server.reading).toBe(0);
    },
  );

  it("throws a precise error without a reactive owner", () => {
    expect(() => useSolidAgent()).toThrow(
      "useEveAgent() must run inside a component or createRoot(). To share one conversation, create it inside createRoot() or a context provider.",
    );
  });

  it("claims the same hydration ids in Solid's server and browser builds, dev and production", async () => {
    const ids: string[] = [];
    for (const file of ["server.js", "server.dev.js", "solid.js", "solid.dev.js"] as const) {
      const { solid, useEveAgent } = await loadSolidBuild(file);
      if (!file.startsWith("server")) vi.stubGlobal("window", {});
      ids.push(
        solid.createRoot(
          (dispose) => {
            useEveAgent({ baseUrl: "https://eve.test" });
            const id = solid.getNextChildId(solid.getOwner()!);
            dispose();
            return id;
          },
          { id: "app" },
        ),
      );
      vi.unstubAllGlobals();
    }

    expect(ids).toEqual(ids.map(() => ids[0]));
  });

  it("accepts a send from another owned scope after settling, in Solid's dev build", async () => {
    agent();
    const { solid, useEveAgent } = await loadSolidBuild("solid.dev.js");
    const { binding, dispose } = solid.createRoot((dispose) => ({
      binding: useEveAgent({ baseUrl: "https://eve.test" }),
      dispose,
    }));
    solid.flush();

    const sent = solid.createRoot((disposeChild) => {
      const sent = binding.send("Weather?");
      disposeChild();
      return sent;
    });

    await expect(sent).resolves.toMatchObject({ deliveryId: "d_0" });
    expect(binding.messages().map((message) => message.role)).toEqual(["user"]);
    dispose();
  });

  it("exposes replaceSession across React, Vue, Svelte, and Solid bindings", async () => {
    vi.stubGlobal("window", {});
    const events = linesOf(
      testTurnFacts(0, "Switched reply.", ["d_switched"]),
      "2026-10-10T00:00:00.000Z",
    ).flatMap((line, index) => eventsOfLine(line, index, "2026-10-10T00:00:00.000Z"));
    const snapshot = {
      session: { sessionId: "session_switched", streamIndex: events.length },
      events,
    };

    let reactBinding!: UseEveAgentReturn;
    function Harness() {
      reactBinding = useReactAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_initial", streamIndex: 0 },
        resume: true,
      });
      return null;
    }
    let renderer!: ReturnType<typeof createRenderer>;
    act(() => {
      renderer = createRenderer(createElement(Harness));
    });
    expect(reactBinding.status).toBe("resuming");
    await act(async () => {
      await reactBinding.replaceSession(snapshot);
    });
    expect(reactBinding.session?.sessionId).toBe("session_switched");
    expect(reactBinding.status).toBe("idle");
    expect(reactBinding.messages).toHaveLength(2);
    act(() => renderer.unmount());

    const vueScope = effectScope();
    const vueBinding = vueScope.run(() => useVueAgent({ baseUrl: "https://eve.test" }))!;
    await vueBinding.replaceSession(snapshot);
    expect(vueBinding.session.value?.sessionId).toBe("session_switched");
    expect(vueBinding.messages.value).toHaveLength(2);
    vueScope.stop();

    let svelteSessionId: string | undefined;
    const svelteBinding = useSvelteAgent({
      baseUrl: "https://eve.test",
      onSessionChange: (next) => {
        svelteSessionId = next?.sessionId;
      },
    });
    await svelteBinding.replaceSession(snapshot);
    expect(svelteSessionId).toBe("session_switched");
    for (const cleanup of mounts.splice(0)) cleanup();

    const { binding: solidBinding, dispose: disposeSolid } = createRoot((dispose) => ({
      binding: useSolidAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_initial", streamIndex: 0 },
        resume: true,
      }),
      dispose,
    }));
    await solidBinding.replaceSession(snapshot);
    flush();
    expect(solidBinding.session()?.sessionId).toBe("session_switched");
    expect(solidBinding.status()).toBe("idle");
    expect(solidBinding.messages()).toHaveLength(2);
    disposeSolid();

    const externalServer = agent();
    externalServer.append(testTurnFacts(0, "External resumed reply.", ["d_ext"]));
    const client = new Client({ baseUrl: "https://eve.test" });
    const externalSession = client.sessions.attach("session_ext");
    let externalBinding!: UseEveAgentReturn;
    function ExternalHarness() {
      externalBinding = useReactAgent({
        session: externalSession,
        resume: true,
      });
      return null;
    }
    let externalRenderer!: ReturnType<typeof createRenderer>;
    act(() => {
      externalRenderer = createRenderer(createElement(ExternalHarness));
    });
    expect(externalBinding.status).toBe("resuming");
    await expect(externalBinding.replaceSession(snapshot)).rejects.toThrow(
      "replaceSession() requires a store backed by an eve Client.",
    );
    expect(externalBinding.status).toBe("resuming");
    await vi.waitFor(() => expect(externalBinding.messages).toHaveLength(2));
    expect(externalBinding.session?.sessionId).toBe("session_ext");
    act(() => externalRenderer.unmount());
  });

  it("forwards redirect and operationId from all 4 framework bindings", async () => {
    vi.stubGlobal("window", {});
    const requests: Array<{ readonly body?: string; readonly redirect?: RequestInit["redirect"] }> =
      [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
      if ((init?.method ?? "GET") === "POST") {
        requests.push({ body: init?.body as string | undefined, redirect: init?.redirect });
        return Response.json(
          { deliveryId: `d_${requests.length}`, ok: true, sessionId: `s_${requests.length}` },
          { status: 202 },
        );
      }
      return new Response(JSON.stringify({ $eve: "stream.ended" }) + "\n", {
        headers: {
          [EVE_STREAM_TAIL_INDEX_HEADER]: "-1",
          [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        },
      });
    });

    let reactAgent!: UseEveAgentReturn;
    function Harness() {
      reactAgent = useReactAgent({
        baseUrl: "https://eve.test",
        operationId: "op-react",
        redirect: "manual",
      });
      return null;
    }
    let renderer!: ReturnType<typeof createRenderer>;
    await act(async () => {
      renderer = createRenderer(createElement(Harness));
    });
    await reactAgent.prewarm();
    await act(async () => {
      renderer.unmount();
    });

    const solidCleanup = createRoot((dispose) => {
      const solidAgent = useSolidAgent({
        baseUrl: "https://eve.test",
        operationId: "op-solid",
        redirect: "follow",
      });
      return { dispose, solidAgent };
    });
    await solidCleanup.solidAgent.prewarm();
    solidCleanup.dispose();

    const svelteAgent = useSvelteAgent({
      baseUrl: "https://eve.test",
      operationId: "op-svelte",
      redirect: "manual",
    });
    await svelteAgent.prewarm();

    const vueScope = effectScope();
    const vueAgent = vueScope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        operationId: "op-vue",
        redirect: "follow",
      }),
    )!;
    await vueAgent.prewarm();
    vueScope.stop();

    expect(requests).toEqual([
      { body: JSON.stringify({ operationId: "op-react" }), redirect: "manual" },
      { body: JSON.stringify({ operationId: "op-solid" }), redirect: "follow" },
      { body: JSON.stringify({ operationId: "op-svelte" }), redirect: "manual" },
      { body: JSON.stringify({ operationId: "op-vue" }), redirect: "follow" },
    ]);
  });

  it("checks the resume precondition before the reactive owner guard", () => {
    expect(() => useSolidAgent({ resume: true })).toThrow(
      "useEveAgent({ resume: true }) requires initialSession or session.",
    );
  });
});

describe("the Vue binding", () => {
  it("requires initialSession or session when resume is enabled", () => {
    const scope = effectScope();
    try {
      expect(() => scope.run(() => useVueAgent({ resume: true }))).toThrow(
        "useEveAgent({ resume: true }) requires initialSession or session.",
      );
    } finally {
      scope.stop();
    }
  });

  it("skips attaching and resuming during SSR when window is absent", async () => {
    agent();
    const scope = effectScope();
    const binding = scope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_ssr", streamIndex: 0 },
        prewarm: true,
        resume: true,
      }),
    )!;
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    expect(binding.session.value?.sessionId).toBe("session_ssr");
    expect(binding.status.value).toBe("idle");
    scope.stop();
  });

  it("cancels deferred mount resume when disposed, reset, or replaced before microtask flush", async () => {
    vi.stubGlobal("window", {});
    const server = agent();

    const disposedScope = effectScope();
    disposedScope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        resume: true,
      }),
    );
    expect(fetch).not.toHaveBeenCalled();
    disposedScope.stop();
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    expect(server.reading).toBe(0);

    const resetScope = effectScope();
    const resetBinding = resetScope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        resume: true,
      }),
    )!;
    expect(resetBinding.status.value).toBe("resuming");
    resetBinding.newSession();
    expect(resetBinding.status.value).toBe("idle");
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    resetScope.stop();

    const events = linesOf(
      testTurnFacts(0, "Replaced reply.", ["d_replaced"]),
      "2026-10-10T00:00:00.000Z",
    ).flatMap((line, index) => eventsOfLine(line, index, "2026-10-10T00:00:00.000Z"));
    const replacedScope = effectScope();
    const replacedBinding = replacedScope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        resume: true,
      }),
    )!;
    expect(replacedBinding.status.value).toBe("resuming");
    await replacedBinding.replaceSession({
      session: { sessionId: "session_2", streamIndex: events.length },
      events,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(replacedBinding.session.value?.sessionId).toBe("session_2");
    expect(replacedBinding.status.value).toBe("idle");
    replacedScope.stop();
  });

  it("aborts an in-flight mount resume when the scope is disposed", async () => {
    vi.stubGlobal("window", {});
    const server = agent();
    const scope = effectScope();
    scope.run(() =>
      useVueAgent({
        baseUrl: "https://eve.test",
        initialSession: { sessionId: "session_1", streamIndex: 0 },
        resume: true,
      }),
    );
    await vi.waitFor(() => expect(server.reading).toBe(1));
    scope.stop();
    await vi.waitFor(() => expect(server.reading).toBe(0));
  });

  it("reports resuming and blocks synchronous submissions until deferred mount resume catches up", async () => {
    vi.stubGlobal("window", {});
    const server = agent();
    server.append(testTurnFacts(0, "Saved reply.", ["d_saved"]));
    const prepareSend = vi.fn((input) => input);
    const scope = effectScope();
    try {
      const binding = scope.run(() =>
        useVueAgent({
          baseUrl: "https://eve.test",
          initialSession: { sessionId: "session_1", streamIndex: 0 },
          resume: true,
          prepareSend,
        }),
      )!;
      expect(binding.status.value).toBe("resuming");
      const earlySend = binding.send("Too early");
      const earlyRespond = binding.respond([{ interactionId: "i_1", text: "Early answer" }]);
      await expect(earlySend).rejects.toThrow("eve session is resuming.");
      await expect(earlyRespond).rejects.toThrow("eve session is resuming.");
      expect(prepareSend).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(binding.messages.value).toHaveLength(2));
      expect(binding.status.value).toBe("idle");

      await binding.send("After catch-up");
      expect(prepareSend).toHaveBeenCalledTimes(1);
    } finally {
      scope.stop();
    }
  });
});
