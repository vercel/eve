import { mock } from "node:test";

import * as realVercelBoard from "@vercel/board";

import { contextStorage } from "../../eve/dist/src/context/container.js";

let fallbackStore = new Map<string, unknown>();
let scopedStores = new WeakMap<object, Map<string, unknown>>();

function currentStore(): Map<string, unknown> {
  const active = contextStorage.getStore();
  if (active === undefined) return fallbackStore;
  let scoped = scopedStores.get(active);
  if (scoped === undefined) {
    scoped = new Map<string, unknown>();
    scopedStores.set(active, scoped);
  }
  return scoped;
}

export function resetTestState(): void {
  fallbackStore = new Map<string, unknown>();
  scopedStores = new WeakMap<object, Map<string, unknown>>();
}

export interface VercelBoardInterceptor {
  board(
    options: Parameters<typeof realVercelBoard.board>[0],
  ): ReturnType<typeof realVercelBoard.board>;
  listBoards(
    options: Parameters<typeof realVercelBoard.listBoards>[0],
  ): ReturnType<typeof realVercelBoard.listBoards>;
}

let boardInterceptor: VercelBoardInterceptor | null = null;

export function setVercelBoardInterceptor(interceptor: VercelBoardInterceptor | null): void {
  boardInterceptor = interceptor;
}

export const realBoard = realVercelBoard.board;

mock.module("@vercel/board", {
  exports: {
    ...realVercelBoard,
    board(options?: Parameters<typeof realVercelBoard.board>[0]) {
      if (boardInterceptor !== null && options?.backend === undefined && !process.env.BOARD_URL) {
        return boardInterceptor.board(options);
      }
      return realVercelBoard.board(options);
    },
    listBoards(options?: Parameters<typeof realVercelBoard.listBoards>[0]) {
      if (boardInterceptor !== null) {
        return boardInterceptor.listBoards(options);
      }
      return realVercelBoard.listBoards(options);
    },
  },
});

mock.module("eve/context", {
  exports: {
    defineState<T>(name: string, initial: () => T) {
      return {
        get(): T {
          const store = currentStore();
          if (!store.has(name)) store.set(name, initial());
          return store.get(name) as T;
        },
        update(fn: (current: T) => T): void {
          const store = currentStore();
          const current = store.has(name) ? (store.get(name) as T) : initial();
          store.set(name, fn(current));
        },
      };
    },
  },
});
