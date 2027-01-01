export type CancelTurnResult =
  | { readonly sessionId: string; readonly status: "accepted" }
  | { readonly status: "no_active_turn" };

export type CancelTurnResponse = CancelTurnResult & { readonly ok: true };
