import { chatReducer, rootReducer, sessionReducer } from "@microsoft/agent-host-protocol";
import type {
  ActionEnvelope,
  ChatAction,
  ChatState,
  RootAction,
  RootState,
  SessionAction,
  SessionState,
  Snapshot,
  StateAction,
  URI,
} from "@microsoft/agent-host-protocol";

function isRootAction(action: StateAction): action is RootAction {
  return action.type.startsWith("root/");
}

function isSessionAction(action: StateAction): action is SessionAction {
  return action.type.startsWith("session/");
}

function isChatAction(action: StateAction): action is ChatAction {
  return action.type.startsWith("chat/");
}

export class ClientMirror {
  root: RootState = { agents: [] };
  readonly sessions = new Map<URI, SessionState>();
  readonly chats = new Map<URI, ChatState>();

  applySnapshot(snapshot: Snapshot): void {
    if (snapshot.resource === "ahp-root://") {
      this.root = snapshot.state as RootState;
      return;
    }
    if (snapshot.resource.startsWith("ahp-session:/")) {
      this.sessions.set(snapshot.resource, snapshot.state as SessionState);
      return;
    }
    if (snapshot.resource.startsWith("ahp-chat:/")) {
      this.chats.set(snapshot.resource, snapshot.state as ChatState);
    }
  }

  apply(envelope: ActionEnvelope): void {
    const action = envelope.action;
    if (envelope.channel === "ahp-root://" && isRootAction(action)) {
      this.root = rootReducer(this.root, action);
      return;
    }
    const session = this.sessions.get(envelope.channel);
    if (session !== undefined && isSessionAction(action)) {
      this.sessions.set(envelope.channel, sessionReducer(session, action));
      return;
    }
    const chat = this.chats.get(envelope.channel);
    if (chat !== undefined && isChatAction(action)) {
      this.chats.set(envelope.channel, chatReducer(chat, action));
    }
  }
}
