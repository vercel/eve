import { afterEach, describe, expect, it, vi } from "vitest";

import { McpClientPool } from "#connections/runtime/mcp-client-pool.js";
import type { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";

function connection(name: string): ResolvedConnectionDefinition {
  return {
    connectionName: name,
    description: name,
    logicalPath: `agent/connections/${name}.ts`,
    protocol: "mcp",
    sourceId: `connections/${name}`,
    sourceKind: "module",
    url: `https://${name}.example.com/mcp`,
  };
}

function spyClose(client: McpConnectionClient) {
  return vi.spyOn(client, "close").mockResolvedValue(undefined);
}

describe("McpClientPool", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hands the same client to later borrowers in the same scope", async () => {
    const pool = new McpClientPool();
    const linear = connection("linear");

    const first = pool.acquire("turn-1", linear);
    const close = spyClose(first);
    await pool.release(first);
    const second = pool.acquire("turn-1", linear);

    expect(second).toBe(first);
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps scopes and connection definitions apart", () => {
    const pool = new McpClientPool();
    const linear = connection("linear");

    const client = pool.acquire("turn-1", linear);

    expect(pool.acquire("turn-2", linear)).not.toBe(client);
    expect(pool.acquire("turn-1", connection("linear"))).not.toBe(client);
  });

  it("closes a returned client after it sits idle", async () => {
    vi.useFakeTimers();
    const pool = new McpClientPool({ idleMs: 1_000 });
    const client = pool.acquire("turn-1", connection("linear"));
    const close = spyClose(client);

    await pool.release(client);
    await vi.advanceTimersByTimeAsync(999);
    expect(close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);
  });

  it("does not close a client while another step still borrows it", async () => {
    vi.useFakeTimers();
    const pool = new McpClientPool({ idleMs: 1_000 });
    const linear = connection("linear");
    const client = pool.acquire("turn-1", linear);
    pool.acquire("turn-1", linear);
    const close = spyClose(client);

    await pool.release(client, { discard: true });
    expect(close).not.toHaveBeenCalled();
    expect(pool.acquire("turn-1", linear)).not.toBe(client);

    await pool.release(client);
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes a failed client as soon as it is returned", async () => {
    const pool = new McpClientPool();
    const linear = connection("linear");
    const client = pool.acquire("turn-1", linear);
    const close = spyClose(client);
    vi.spyOn(client, "reusable", "get").mockReturnValue(false);

    await pool.release(client);

    expect(close).toHaveBeenCalledOnce();
    expect(pool.acquire("turn-1", linear)).not.toBe(client);
  });

  it("closes the least recently returned idle clients over the cap", async () => {
    const pool = new McpClientPool({ maxIdleClients: 1 });
    const older = pool.acquire("turn-1", connection("linear"));
    const newer = pool.acquire("turn-2", connection("linear"));
    const closeOlder = spyClose(older);
    const closeNewer = spyClose(newer);

    await pool.release(older);
    await pool.release(newer);

    await vi.waitFor(() => expect(closeOlder).toHaveBeenCalledOnce());
    expect(closeNewer).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);
  });

  it("closes idle clients on demand but leaves borrowed ones open", async () => {
    const pool = new McpClientPool();
    const idle = pool.acquire("turn-1", connection("linear"));
    const borrowed = pool.acquire("turn-1", connection("github"));
    const closeIdle = spyClose(idle);
    const closeBorrowed = spyClose(borrowed);
    await pool.release(idle);

    await pool.closeIdle();

    expect(closeIdle).toHaveBeenCalledOnce();
    expect(closeBorrowed).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);
  });

  it("cancels idle eviction when re-acquired and ignores duplicate releases", async () => {
    vi.useFakeTimers();
    const pool = new McpClientPool({ idleMs: 1_000 });
    const linear = connection("linear");
    const client = pool.acquire("turn-1", linear);
    const close = spyClose(client);

    await pool.release(client);
    await pool.release(client);
    await vi.advanceTimersByTimeAsync(500);
    expect(pool.acquire("turn-1", linear)).toBe(client);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(close).not.toHaveBeenCalled();

    await pool.release(client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(close).toHaveBeenCalledOnce();
  });

  it("evicts an overdue idle client by wall clock even if its timer has not fired", async () => {
    let now = 1_000;
    const pool = new McpClientPool({ idleMs: 500, now: () => now });
    const linear = connection("linear");
    const first = pool.acquire("s1", linear);
    const close = spyClose(first);

    await pool.release(first);
    now += 600;
    const second = pool.acquire("s1", linear);

    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });

  it("retires an unhealthy leased client on acquire and closes it once its leases return", async () => {
    const pool = new McpClientPool();
    const linear = connection("linear");
    const first = pool.acquire("s1", linear);
    expect(pool.acquire("s1", linear)).toBe(first);
    const closeFirst = spyClose(first);
    vi.spyOn(first, "reusable", "get").mockReturnValue(false);

    const second = pool.acquire("s1", linear);
    const closeSecond = spyClose(second);

    expect(second).not.toBe(first);
    expect(pool.acquire("s1", linear)).toBe(second);
    expect(closeFirst).not.toHaveBeenCalled();

    await pool.release(first);
    expect(closeFirst).not.toHaveBeenCalled();

    await pool.release(first);
    expect(closeFirst).toHaveBeenCalledOnce();
    expect(closeSecond).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);

    await pool.release(second);
    await pool.release(second);
    expect(pool.acquire("s1", linear)).toBe(second);
  });

  it("evicts an unhealthy idle client on acquire and returns a fresh client", async () => {
    const pool = new McpClientPool();
    const linear = connection("linear");
    const first = pool.acquire("s1", linear);
    const closeFirst = spyClose(first);

    await pool.release(first);
    vi.spyOn(first, "reusable", "get").mockReturnValue(false);

    const second = pool.acquire("s1", linear);

    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(closeFirst).toHaveBeenCalledOnce());
  });
});
