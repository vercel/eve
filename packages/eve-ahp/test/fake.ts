import type { AuthResult } from "eve/channels/auth";
import type { Answer } from "eve/events";

import type {
  AhpEveEvent,
  AhpRuntime,
  AhpSessionOps,
  AhpStreamOptions,
} from "../extension/lib/runtime.ts";

type Waiter = () => void;

export class FakeSession implements AhpSessionOps {
  readonly id: string;
  readonly history: AhpEveEvent[] = [];
  readonly answers: Answer[][] = [];
  readonly answerAuths: (AuthResult | null)[] = [];
  readonly sent: { text: string; idempotencyKey: string }[] = [];
  readonly sentAuths: (AuthResult | null)[] = [];
  readonly address: string;
  active = false;
  activeTurnId: string | undefined;
  lastTurnId: string | undefined;
  lastAuth: AuthResult | null = null;
  ended = false;
  respondHook: ((answers: readonly Answer[]) => void | Promise<void>) | undefined;
  deliveryPrincipal:
    | { readonly id: string; readonly type: string; readonly issuer?: string }
    | undefined;
  private line = 0;
  private waiters: Waiter[] = [];

  constructor(id: string, address: string) {
    this.id = id;
    this.address = address;
  }

  emit(type: string, data?: unknown, at?: string): AhpEveEvent {
    const event: AhpEveEvent = {
      type,
      ...(data !== undefined && { data }),
      meta: {
        position: { line: this.line, index: 0 },
        at: at ?? new Date().toISOString(),
        endOfLine: true,
      },
    };
    this.line += 1;
    this.history.push(event);
    for (const wake of this.waiters.splice(0)) wake();
    return event;
  }

  async send(
    text: string,
    options: { readonly auth: AuthResult | null; readonly idempotencyKey: string },
  ): Promise<void> {
    this.sent.push({ text, idempotencyKey: options.idempotencyKey });
    this.sentAuths.push(options.auth);
    this.lastAuth = options.auth;
    void this.simulate(text);
  }

  private async simulate(text: string): Promise<void> {
    const turnId = `turn-${this.line}`;
    const deliveryId = `d-${this.line}`;
    this.lastTurnId = turnId;
    const admission = {
      deliveryId,
      source: { channel: "ahp" },
      ...(this.deliveryPrincipal !== undefined
        ? { principal: this.deliveryPrincipal }
        : this.lastAuth !== null && {
            principal: {
              id: this.lastAuth.principalId,
              type: this.lastAuth.principalType,
              ...(this.lastAuth.issuer !== undefined && { issuer: this.lastAuth.issuer }),
            },
          }),
    };
    if (this.active) {
      this.emit("delivery.admitted", admission);
      return;
    }
    this.emit("delivery.admitted", admission);
    this.emit("delivery.consumed", {
      deliveryId,
      turnId,
      parts: [{ kind: "text", text }],
    });
    this.emit("turn.started", { turnId, cause: { kind: "delivery" }, follows: null });
    this.active = true;
    this.activeTurnId = turnId;
    if (text.includes("hold")) {
      this.emit("content.delta", { partId: `p-${turnId}`, kind: "text", delta: "Working" });
      return;
    }
    if (text.includes("fail")) {
      this.emit("content.completed", {
        partId: `p-${this.line}`,
        kind: "text",
        phase: "reply",
        value: "partial",
      });
      this.emit("turn.settled", {
        turnId,
        outcome: "failed",
        error: { code: "TURN_FAILED", message: "Turn failed" },
      });
      this.active = false;
      this.activeTurnId = undefined;
      return;
    }
    if (text.includes("approve")) {
      this.emit("model.requested", { runId: "r1", owner: { turnId } });
      this.emit("call.requested", {
        callId: "call-1",
        owner: { runId: "r1" },
        capability: { kind: "tool", name: "write_file", label: "Write file" },
        input: { path: "a.txt" },
      });
      this.emit("interaction.opened", {
        interactionId: "int-1",
        subject: { callId: "call-1" },
        request: {
          kind: "approval",
          prompt: "Allow writing a.txt?",
          title: "Write file",
          options: [
            { id: "approve", label: "Allow", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ],
        },
      });
      return;
    }
    if (text.includes("ask")) {
      this.emit("interaction.opened", {
        interactionId: "int-ask",
        subject: { turnId },
        request: {
          kind: "question",
          prompt: "Which environment?",
          options: [
            { id: "staging", label: "Staging" },
            { id: "production", label: "Production" },
          ],
        },
      });
      return;
    }
    if (text.includes("issuer-auth")) {
      this.emit("interaction.opened", {
        interactionId: "int-issuer-auth",
        subject: { turnId },
        request: {
          kind: "sign-in",
          prompt: "Sign in to the issuer",
          signIn: {
            name: "issuer",
            displayName: "Issuer",
            grant: "https://api.issuer.example",
            url: "https://issuer.example/login",
            principal: { id: "dup", issuer: "https://issuer-a.example" },
          },
        },
      });
      return;
    }
    if (text.includes("auth")) {
      this.emit("interaction.opened", {
        interactionId: "int-auth",
        subject: { turnId },
        request: {
          kind: "sign-in",
          prompt: "Sign in to GitHub",
          signIn: {
            name: "github",
            displayName: "GitHub",
            grant: "https://api.github.com",
            url: "https://github.com/login",
          },
        },
      });
      return;
    }
    if (text.includes("subagent")) {
      this.emit("call.requested", {
        callId: "call-agent",
        owner: { turnId },
        capability: { kind: "agent", name: "researcher", label: "Researcher" },
      });
      this.emit("task.started", {
        taskId: "task-agent",
        startedBy: { callId: "call-agent" },
        kind: "agent",
        name: "Researcher",
      });
      this.emit("child.opened", {
        sessionId: "child-1",
        owner: { callId: "call-agent" },
        name: "Researcher",
        stream: "/child",
      });
      this.emit("content.delta", { partId: "p-two", kind: "text", delta: "Hello" });
      this.emit("content.completed", {
        partId: "p-two",
        kind: "text",
        phase: "reply",
        value: "Hello",
      });
      this.emit("turn.settled", { turnId, outcome: "completed" });
      this.active = false;
      this.activeTurnId = undefined;
      return;
    }
    this.emit("content.delta", { partId: `p-${this.line}`, kind: "text", delta: "Hel" });
    this.emit("content.delta", { partId: `p-${this.line}`, kind: "text", delta: "lo" });
    this.emit("content.delta", { partId: `r-${this.line}`, kind: "reasoning", delta: "Think" });
    this.emit("content.completed", {
      partId: `p-${this.line}`,
      kind: "text",
      phase: "reply",
      value: "Hello",
    });
    this.emit("turn.settled", { turnId, outcome: "completed" });
    this.active = false;
    this.activeTurnId = undefined;
  }

  emitTurn(index: number, text: string): void {
    const turnId = `page-turn-${index}`;
    const deliveryId = `page-delivery-${index}`;
    this.emit("delivery.admitted", { deliveryId, source: { channel: "ahp" } });
    this.emit("delivery.consumed", {
      deliveryId,
      turnId,
      parts: [{ kind: "text", text }],
    });
    this.emit("turn.started", { turnId, cause: { kind: "delivery" }, follows: null });
    this.emit("content.completed", {
      partId: `page-part-${index}`,
      kind: "text",
      phase: "reply",
      value: `reply ${index}`,
    });
    this.emit("turn.settled", { turnId, outcome: "completed" });
  }

  async respond(
    answers: readonly Answer[],
    options: { readonly auth: AuthResult | null } = { auth: null },
  ): Promise<void> {
    this.answers.push([...answers]);
    this.answerAuths.push(options.auth);
    if (this.respondHook !== undefined) await this.respondHook(answers);
    return;
  }

  async cancel(): Promise<void> {
    const turnId = this.activeTurnId ?? `turn-${this.line}`;
    this.emit("turn.settled", { turnId, outcome: "cancelled" });
    this.active = false;
    this.activeTurnId = undefined;
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  async *stream(options: AhpStreamOptions = {}): AsyncIterable<AhpEveEvent> {
    let index = options.startIndex ?? 0;
    let cursor = 0;
    for (;;) {
      while (cursor < this.history.length) {
        const event = this.history[cursor]!;
        cursor += 1;
        if (event.meta.position.line >= index) yield event;
      }
      if (options.follow === false) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }
}

export class FakeRuntime implements AhpRuntime {
  readonly sessions = new Map<string, FakeSession>();
  private next = 1;

  session(address: string): FakeSession {
    const existing = this.sessions.get(address);
    if (existing !== undefined) return existing;
    const session = new FakeSession(`s-${this.next++}`, address);
    this.sessions.set(address, session);
    return session;
  }

  async create(
    address: string,
    state: Readonly<Record<string, unknown>>,
    _title: string,
  ): Promise<AhpSessionOps> {
    void state;
    if (this.sessions.has(address)) {
      throw new Error("AHP channel address already exists");
    }
    return this.session(address);
  }

  async resolve(address: string): Promise<AhpSessionOps | undefined> {
    return this.sessions.get(address);
  }

  attach(sessionId: string): AhpSessionOps {
    const existing = [...this.sessions.values()].find((session) => session.id === sessionId);
    if (existing !== undefined) return existing;
    const session = new FakeSession(sessionId, `child:${sessionId}`);
    this.sessions.set(session.address, session);
    return session;
  }
}

export function eventFrame(frame: { kind: string; text?: string; data?: Uint8Array }): string {
  if (frame.kind === "text") return frame.text!;
  if (frame.kind === "binary") return new TextDecoder().decode(frame.data);
  throw new Error("unexpected frame");
}
