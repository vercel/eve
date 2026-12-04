import { mock } from "node:test";

import * as realVercelBoard from "@vercel/board";

let store = new Map<string, unknown>();
let contextError: Error | null = null;

export function resetTestState(): void {
  store = new Map<string, unknown>();
  contextError = null;
}

export function setContextError(error: Error | null): void {
  contextError = error;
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
          if (contextError !== null) throw contextError;
          if (!store.has(name)) store.set(name, initial());
          return store.get(name) as T;
        },
        update(fn: (current: T) => T): void {
          if (contextError !== null) throw contextError;
          const current = store.has(name) ? (store.get(name) as T) : initial();
          store.set(name, fn(current));
        },
      };
    },
  },
});
