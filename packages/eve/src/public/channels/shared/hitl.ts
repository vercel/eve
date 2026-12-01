import type { ChannelResolveSession } from "#channel/channel-operations.js";
import type { RequestSettlement } from "#channel/interaction-prompts.js";
import { findPendingAuthorization } from "#channel/pending-authorization.js";
import { resolvedPromptLabel } from "#channel/resolved-prompt.js";
import type { SignIn } from "#channel/sign-in.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";

export interface StoredHitlPrompt {
  readonly messageId: string;
  readonly options: readonly Pick<InteractionOption, "id" | "label">[];
  readonly text: string;
}

export function registerHitlPrompt<T extends StoredHitlPrompt>(
  map: Record<string, T> | undefined,
  interactionId: string,
  entry: T,
): Record<string, T> {
  return { ...map, [interactionId]: entry };
}

export function takeHitlPrompt<T extends StoredHitlPrompt>(
  map: Record<string, T> | undefined,
  resolution: RequestSettlement,
  by?: string,
): { readonly entry: T; readonly label: string; readonly rest: Record<string, T> } | undefined {
  const entry = map?.[resolution.interactionId];
  if (entry === undefined) return undefined;
  const { [resolution.interactionId]: _, ...rest } = map ?? {};
  return {
    entry,
    label: resolvedPromptLabel(resolution, entry.options, by),
    rest,
  };
}

export function formatAuthPromptText(
  signIn: Pick<SignIn, "displayName" | "instructions" | "userCode">,
): string {
  return [
    `Authorization required for ${signIn.displayName}.`,
    signIn.instructions,
    signIn.userCode === undefined ? undefined : `Code: ${signIn.userCode}`,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
}

export async function lookupPendingAuthorization(
  resolveSession: ChannelResolveSession,
  continuationToken: string,
  predicate: (signIn: SignIn) => boolean = (signIn) => signIn.responseId === undefined,
): Promise<SignIn | undefined> {
  const session = await resolveSession(continuationToken);
  if (session === undefined) return undefined;
  return findPendingAuthorization(session, predicate);
}
