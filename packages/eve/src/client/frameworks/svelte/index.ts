export {
  useEveAgent,
  type PrepareSend,
  type UseEveAgentOptions,
  type UseEveAgentReturn,
  type UseEveAgentSnapshot,
  type UseEveAgentStatus,
} from "#client/frameworks/svelte/use-eve-agent.js";

export { type AskedCall } from "#protocol/session-projection/reader.js";
export { signInEnding, type Interaction } from "#protocol/session-projection/ui-selectors.js";
export type {
  AgentObservation,
  AgentObservationReason,
  FollowAgents,
  FollowedChild,
  ConversationAgentSession,
  ConversationState,
} from "#client/conversation-state.js";
export type { UploadedFile, UploadFileInput, UploadFileOptions } from "#client/types.js";

export type {
  EveDataPart,
  EveInteractionPart,
  EveMessage,
  EveMessageMetadata,
  EveMessagePart,
  EveToolPart,
} from "#client/message-types.js";
