import type { ActiveTurnSnapshot } from "eve/channels";

export const BRIEF_TASK_LABEL = "Preparing rollout brief";

export function briefHookToken(gateKey: string): string {
  return `e2e:agent-channels:brief:${gateKey}`;
}

export interface SlackTriageRecord {
  readonly active: ActiveTurnSnapshot | null;
  readonly classifierCalled: boolean;
  readonly decision: "drop_no_session" | "drop_sidechat" | "steer_caller" | "steer_participant";
  readonly fastPath: boolean;
  readonly userId: string;
}

const triageRecords = new Map<string, SlackTriageRecord[]>();

function triageKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

export function recordTriageDecision(
  channelId: string,
  threadTs: string,
  record: SlackTriageRecord,
): void {
  const key = triageKey(channelId, threadTs);
  const existing = triageRecords.get(key) ?? [];
  existing.push(record);
  triageRecords.set(key, existing);
}

export function readTriageDecisions(
  channelId: string,
  threadTs: string,
): readonly SlackTriageRecord[] {
  return triageRecords.get(triageKey(channelId, threadTs)) ?? [];
}

let nextStubTs = 0;

export async function slackApiStub(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
  const text = await request.text();
  const body: Record<string, unknown> = request.headers
    .get("content-type")
    ?.includes("application/json")
    ? (JSON.parse(text) as Record<string, unknown>)
    : Object.fromEntries(new URLSearchParams(text));
  const channel = typeof body.channel === "string" ? body.channel : undefined;
  nextStubTs += 1;
  const ts = `${Math.floor(Date.now() / 1000)}.${String(nextStubTs % 1_000_000).padStart(6, "0")}`;

  const response: Record<string, unknown> = {
    bot_id: "B_E2E_BOT",
    channel,
    has_more: false,
    message: { ts },
    messages: [],
    ok: true,
    team_id: "T_TRIAGE",
    ts,
    user_id: "U_BOT",
  };

  if (method === "conversations.info") {
    response.channel = {
      id: channel,
      is_channel: true,
      is_im: false,
      is_mpim: false,
      is_private: false,
      name: "release-checklist",
    };
  }

  if (method === "users.info") {
    const userId = typeof body.user === "string" ? body.user : "U_ALICE";
    const isBob = userId === "U_BOB";
    response.user = {
      id: userId,
      is_bot: false,
      name: isBob ? "bob" : "alice",
      profile: {
        display_name: isBob ? "bob" : "alice",
        email: isBob ? "bob@example.com" : "alice@example.com",
        real_name: isBob ? "Bob" : "Alice",
      },
      real_name: isBob ? "Bob" : "Alice",
    };
  }

  return Response.json(response);
}
