// @linux-only: in-memory channel subscription dispatch
import { expect, it, vi } from "vitest";
import { emitGitHubWebhook } from "#channels/github/subscriptions.js";
import { githubChannel } from "#channels/github/githubChannel.js";
import { createAgentNodeBundle } from "#compiler/resolve/graph.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { readEventCatalog } from "#execution/subscriptions/event-definitions.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { registerInProcessSubscriptions } from "#execution/hosts.js";
import { createInProcessSubscriptionOwners } from "#hosts/runtime/in-process-subscriptions.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { createEmitChannelEventFn } from "#execution/subscriptions/emit.js";
import { offeredSubscriptions, subscribeToChannel } from "#execution/subscriptions/tools.js";
import type { ChannelOnEvent } from "#shared/channel-subscriptions.js";

it("resolves a commit once for all watchers and stops resolving when the last PR merges", async () => {
  const sha = "a".repeat(40);
  const repository = { full_name: "Vercel/Eve" };
  const fetch = vi.fn(async () =>
    Response.json([{ number: 7, state: "open", base: { repo: repository }, head: { sha } }]),
  );
  const notify = vi.fn<ChannelOnEvent>(() => null);
  const github = githubChannel({
    credentials: { appSlug: "test", installationToken: "test" },
    api: {
      fetch: async (url) =>
        String(url).endsWith("/apps/test") ? Response.json({ events: ["status"] }) : fetch(),
    },
    experimental: { subscriptions: { events: ["status"], onEvent: notify } },
  });
  const { graph } = await compileFromMemory({ model: "openai/gpt-5.4", channels: { github } });
  const bundle = createAgentNodeBundle(graph);
  const source = bundle.compiledArtifactsSource;
  const offered = offeredSubscriptions(bundle.resolvedAgent.channels);
  const catalog = await readEventCatalog(offered[0]!.catalog);
  const local = createInProcessSubscriptionOwners();
  const restore = registerInProcessSubscriptions(local.owners);
  const subscribe = (sessionId: string, number?: number) => {
    const ctx = new ContextContainer();
    ctx.setVirtualContext(SessionIdKey, sessionId);
    ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
    const input = { owner: "vercel", repo: "eve", ...(number && { number }) };
    return subscribeToChannel(
      offered,
      { source: "github", event: "status", input, ttlMs: null },
      undefined,
      ctx,
    );
  };
  const emit = createEmitChannelEventFn("github", catalog, () => source);
  const send = (id: string, pull?: { number: number; merged: boolean }) =>
    emitGitHubWebhook({
      headers: new Headers({
        "x-github-event": pull ? "pull_request" : "status",
        "x-github-delivery": id,
      }),
      body: JSON.stringify({
        repository,
        sha,
        ...(pull && { action: "closed", pull_request: pull }),
      }),
      appSlug: async () => undefined,
      contentType: "application/json",
      declaredEvents: catalog,
      emit,
    });
  try {
    await subscribe("broad");
    await send("before");
    expect(fetch).not.toHaveBeenCalled();
    await subscribe("alice", 7);
    await subscribe("bob", 7);
    await subscribe("alice", 8);
    await send("closed", { number: 7, merged: false });
    await send("watched");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      notify.mock.calls.map(([{ sessionId, event }]) => [sessionId, event.data.numbers]),
    ).toEqual([
      ["broad", []],
      ["broad", []],
      ["alice", [7]],
      ["bob", [7]],
    ]);
    await send("merged7", { number: 7, merged: true });
    await send("merged8", { number: 8, merged: true });
    await send("after");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(5);
  } finally {
    restore();
    local.close();
  }
});
