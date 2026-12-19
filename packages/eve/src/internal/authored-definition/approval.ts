import {
  expectFunction,
  expectObjectRecord,
  expectOnlyKnownKeys,
  expectPositiveInteger,
} from "#internal/authored-module.js";
import type {
  Approval,
  ApprovalPolicy,
  ApprovalPrompt,
  ApprovalResponsePolicy,
} from "#approval/definition.js";

export function normalizeApproval(value: unknown, message: string): Approval {
  if (typeof value === "function") return value as Approval;

  const approval = expectObjectRecord(value, message);
  expectOnlyKnownKeys(approval, ["request", "prompt", "response", "expiresAfterMs"], message);
  const request = expectFunction<ApprovalPolicy>(approval.request, message);
  const prompt =
    approval.prompt === undefined
      ? undefined
      : expectFunction<ApprovalPrompt>(approval.prompt, message);
  const response =
    approval.response === undefined
      ? undefined
      : expectFunction<ApprovalResponsePolicy>(approval.response, message);
  const expiresAfterMs =
    approval.expiresAfterMs === undefined
      ? undefined
      : expectPositiveInteger(
          approval.expiresAfterMs,
          `${message} Expected "expiresAfterMs" to be a positive integer number of milliseconds.`,
        );
  return { request, prompt, response, ...(expiresAfterMs !== undefined && { expiresAfterMs }) };
}

export function normalizeAgentApproval(value: unknown, message: string): ApprovalPolicy {
  return expectFunction<ApprovalPolicy>(value, message);
}
