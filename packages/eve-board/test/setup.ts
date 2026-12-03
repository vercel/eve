import { mock } from "node:test";

import * as realVercelBoard from "@vercel/board";

let store = new Map<string, unknown>();

export function resetTestState(): void {
  store = new Map<string, unknown>();
}

export interface VercelBoardInterceptor {
  board(
    options: Parameters<typeof realVercelBoard.board>[0],
    real: typeof realVercelBoard.board,
  ): ReturnType<typeof realVercelBoard.board>;
  listBoards(
    options: Parameters<typeof realVercelBoard.listBoards>[0],
    real: typeof realVercelBoard.listBoards,
  ): ReturnType<typeof realVercelBoard.listBoards>;
}

let boardInterceptor: VercelBoardInterceptor | null = null;

export function setVercelBoardInterceptor(interceptor: VercelBoardInterceptor | null): void {
  boardInterceptor = interceptor;
}

export const realBoard = realVercelBoard.board;
export const realListBoards = realVercelBoard.listBoards;

mock.module("@vercel/board", {
  exports: {
    ...realVercelBoard,
    board(options?: Parameters<typeof realVercelBoard.board>[0]) {
      if (boardInterceptor !== null && options?.backend === undefined && !process.env.BOARD_URL) {
        return boardInterceptor.board(options, realVercelBoard.board);
      }
      return realVercelBoard.board(options);
    },
    listBoards(options?: Parameters<typeof realVercelBoard.listBoards>[0]) {
      if (boardInterceptor !== null) {
        return boardInterceptor.listBoards(options, realVercelBoard.listBoards);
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
          if (!store.has(name)) store.set(name, initial());
          return store.get(name) as T;
        },
        update(fn: (current: T) => T): void {
          const current = store.has(name) ? (store.get(name) as T) : initial();
          store.set(name, fn(current));
        },
      };
    },
  },
});
