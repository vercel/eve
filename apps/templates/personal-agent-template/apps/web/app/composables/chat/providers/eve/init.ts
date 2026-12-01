import { effectScope, shallowRef, watch } from "vue";
import type { ShallowRef } from "vue";
import type { ThreadState } from "#eve/types/thread";
import type { UseEveAgentSnapshot, UseEveAgentReturn } from "eve/vue";
import { useEveAgent } from "eve/vue";
import type { UIMessage } from "ai";
import type { ChatSessionOptions, EveStreamEvent } from "~/composables/chat/types";
import { toUIMessages } from "./adapter";
import {
  clearAuthorizationChallenges,
  recordAuthorizationEvent,
} from "~/composables/chat/useAuthorizationChallenges";
import { persistThreadState } from "./thread-state";
import { recordStreamEvent, resetTurnEventCounts } from "./stream-log";

type ChatBinding = {
  agent: UseEveAgentReturn;
  historyMessages: ShallowRef<UIMessage[]>;
  busy: ShallowRef<boolean>;
  indeterminate: boolean;
  generation: number;
  reset: () => void;
  restart: () => Promise<boolean>;
};

const agentsByChatId = new Map<string, ChatBinding>();
let activeChatId: string | undefined;

/** Event types that commit a turn's work and are safe to persist mid-turn. */
const COMMIT_EVENTS = new Set([
  "turn.paused",
  "response.admitted",
  "delivery.settled",
  "session.ended",
]);

function retiredMessages(sessionId: string, events: readonly EveStreamEvent[]) {
  // Project archives through the bundled Vue API without retaining a live binding or transport.
  const scope = effectScope();
  try {
    return scope.run(() =>
      toUIMessages(useEveAgent({ initialEvents: events }).messages.value).map((message) => ({
        ...message,
        id: `${sessionId}:${message.id}`,
        metadata: { retired: true },
      })),
    )!;
  } finally {
    scope.stop();
  }
}

export function getOrCreateEveAgent(chatId: string, options?: ChatSessionOptions) {
  let binding = agentsByChatId.get(chatId);
  if (activeChatId !== chatId) {
    activeChatId = chatId;
    clearAuthorizationChallenges();
    for (const event of binding?.agent.events.value ?? options?.initialEvents ?? [])
      recordAuthorizationEvent(event);
  }
  if (binding) {
    return binding;
  }

  const history = shallowRef<NonNullable<ThreadState["history"]>>(options?.history ?? []);
  const historyMessages = shallowRef(
    history.value.flatMap((snapshot) =>
      retiredMessages(snapshot.session.sessionId, snapshot.events as EveStreamEvent[]),
    ),
  );
  let persistence = Promise.resolve();

  const agent = useEveAgent({
    initialSession: options?.initialSession,
    initialEvents: options?.initialEvents,
    onEvent: (event) => {
      if (activeChatId === chatId) recordAuthorizationEvent(event);

      if (!import.meta.dev) return;
      if (event.type === "turn.started") resetTurnEventCounts();
      recordStreamEvent(event.type);
    },
  });

  // Serialize saves so a later state never lands before an earlier one.
  function queuePersist(snapshot: Pick<UseEveAgentSnapshot, "events" | "session">) {
    const archived = history.value;
    persistence = persistence
      .catch(() => {})
      .then(() => persistThreadState(chatId, snapshot, archived));
    void persistence.catch(() => {});
  }

  // Acceptance is not completion. Save committed idle/person-waiting/catch-up states, including
  // admitted answers, in order rather than relying on the live turn's onFinish callback.
  watch(
    () => [agent.events.value, agent.session.value, agent.status.value] as const,
    () => {
      if (agent.status.value === "resuming") return;
      const events = agent.events.value;
      const tail = events.at(-1);

      if (agent.status.value !== "idle") {
        let boundary = false;
        for (
          let index = events.length - 1;
          index >= 0 && events[index]!.meta.position.line === tail?.meta.position.line;
          index -= 1
        ) {
          if (COMMIT_EVENTS.has(events[index]!.type)) {
            boundary = true;
            break;
          }
        }
        if (!boundary) return;
      }

      queuePersist({ events: [...events], session: agent.session.value });
    },
    { flush: "post" },
  );

  const created: ChatBinding = {
    agent,
    historyMessages,
    busy: shallowRef(false),
    indeterminate: false,
    generation: 0,
    reset() {
      created.generation += 1;
      created.indeterminate = false;
      agent.newSession();
      if (activeChatId === chatId) clearAuthorizationChallenges();
    },
    async restart() {
      const generation = created.generation;
      const session = agent.session.value;
      const events = [...agent.events.value];
      if (session && events.length) {
        // Finish pending writes before retiring the binding; a failed save must not erase it.
        queuePersist({ events, session });
        await persistence;
        if (generation !== created.generation) return false;
        history.value = [...history.value, { session: { ...session }, events }];
        historyMessages.value = [
          ...historyMessages.value,
          ...retiredMessages(session.sessionId, events),
        ];
      }
      created.reset();
      return true;
    },
  };

  agentsByChatId.set(chatId, created);
  return created;
}

export function removeEveAgent(chatId: string) {
  agentsByChatId.delete(chatId);
}

export function resetAllEveAgents() {
  for (const binding of agentsByChatId.values()) {
    binding.reset();
  }
  agentsByChatId.clear();
  activeChatId = undefined;
  clearAuthorizationChallenges();
}
