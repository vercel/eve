export type {
  Approval,
  ApprovalConfiguration,
  ApprovalContext,
  ApprovalPolicy,
  ApprovalPrompt,
  ApprovalPromptContext,
  ApprovalRequest,
  ApprovalResponse,
  ApprovalResponseAuth,
  ApprovalResponseContext,
  ApprovalResponseDecision,
  ApprovalResponsePolicy,
  ApprovalResponseSession,
  ApprovalStatus,
  ConnectionToolAnnotations,
} from "#definitions/authoring/approval.js";
export type { AutoApprovalOptions } from "#tools/approval/policies.js";
export { always, auto, never, once, steered } from "#tools/approval/policies.js";
