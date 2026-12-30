import type { ModelMessage } from "ai";

import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { isObject } from "#shared/guards.js";

export type CorpusProvider = "anthropic" | "openai" | "google";

export interface ProviderWireTranscript {
  readonly id: string;
  readonly messages: readonly HarnessModelMessage[];
  readonly provider: CorpusProvider;
}

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export const TINY_PDF_BASE64 = "JVBERi0xLjAKMSAwIG9iago8PD4+CmVuZG9iagp0cmFpbGVyCjw8Pj4KJSVFT0YK";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const PROVIDER_WIRE_CORPUS: readonly ProviderWireTranscript[] = [
  {
    id: "anthropic-thinking-tools-media",
    messages: [
      createUserMessage("user", "Inspect the latency chart and summarize anomalies."),
      {
        content: [
          {
            providerOptions: { anthropic: { signature: `sig_${"S".repeat(256)}` } },
            text: "Checking the chart series before invoking the telemetry reader.",
            type: "reasoning",
          },
          {
            providerOptions: { anthropic: { redactedData: `redacted_${"R".repeat(256)}` } },
            text: "",
            type: "reasoning",
          },
          {
            input: { metric: "p99_ms", window: "1h" },
            toolCallId: "anth_call_1",
            toolName: "inspect_chart",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                {
                  text: "Detected one 420ms spike at 14:05 UTC.",
                  type: "text",
                },
                {
                  data: TINY_PNG_BASE64,
                  mediaType: "image/png",
                  type: "image-data",
                },
              ],
            },
            toolCallId: "anth_call_1",
            toolName: "inspect_chart",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      {
        content: [
          {
            text: "Latency remained steady except for a brief 420ms spike at 14:05 UTC.",
            type: "text",
          },
        ],
        role: "assistant",
      },
      createUserMessage("user", "List concrete next actions from that spike."),
    ],
    provider: "anthropic",
  },
  {
    id: "openai-responses-reasoning-opaque-truncated",
    messages: [
      createUserMessage("user", "Audit service health and draft a rollout checklist."),
      {
        content: [
          {
            kind: "openai.compaction",
            providerOptions: {
              openai: { encryptedContent: `cmp_${"C".repeat(512)}`, itemId: "cmp_01" },
            },
            type: "custom",
          },
          {
            providerOptions: {
              openai: {
                itemId: "rs_01",
                reasoningEncryptedContent: `enc_${"E".repeat(512)}`,
              },
            },
            text: "Gathering service telemetry via metrics query.",
            type: "reasoning",
          },
          {
            input: { region: "us-east", service: "edge-router" },
            providerOptions: { openai: { itemId: "fc_01" } },
            toolCallId: "oai_call_1",
            toolName: "query_metrics",
            type: "tool-call",
          },
        ],
        providerOptions: { openai: { itemId: "msg_01" } },
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "json",
              value: { healthy: true, region: "us-east", replicas: 6 },
            },
            providerOptions: { openai: { itemId: "fco_01" } },
            toolCallId: "oai_call_1",
            toolName: "query_metrics",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      {
        content: [
          {
            providerOptions: { openai: { finishReason: "length", itemId: "msg_trunc_01" } },
            text: "Rollout checklist: 1. Drain canary pool. 2. Verify error budget stays below",
            type: "text",
          },
        ],
        providerOptions: { openai: { finishReason: "length", itemId: "msg_trunc_01" } },
        role: "assistant",
      },
      createUserMessage("user", "Finish the rollout checklist from step 2 onward."),
    ],
    provider: "openai",
  },
  {
    id: "gemini-vertex-duplicated-thought-signatures",
    messages: [
      createUserMessage("user", [
        { text: "Verify every node label in this architecture diagram.", type: "text" },
        {
          data: TINY_PNG_BASE64,
          filename: "diagram.png",
          mediaType: "image/png",
          type: "file",
        },
      ]),
      {
        content: [
          {
            providerOptions: {
              googleVertex: { thoughtSignature: `gv_${"T".repeat(1024)}` },
              vertex: { thoughtSignature: `gv_${"T".repeat(1024)}` },
            },
            text: "Extracting node labels with diagram parser.",
            type: "reasoning",
          },
          {
            input: { diagram: "diagram.png" },
            providerOptions: {
              googleVertex: { thoughtSignature: `gv_${"G".repeat(2048)}` },
              vertex: { thoughtSignature: `gv_${"G".repeat(2048)}` },
            },
            toolCallId: "gem_call_1",
            toolName: "render_diagram",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: "Parsed 4 nodes: ingress, router, worker, storage.", type: "text" },
                {
                  data: TINY_PDF_BASE64,
                  filename: "report.pdf",
                  mediaType: "application/pdf",
                  type: "file-data",
                },
              ],
            },
            toolCallId: "gem_call_1",
            toolName: "render_diagram",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
      {
        content: [
          {
            text: "All four labels match the topology: ingress, router, worker, and storage.",
            type: "text",
          },
        ],
        role: "assistant",
      },
      createUserMessage("user", "Confirm the failover path between worker and storage."),
    ],
    provider: "google",
  },
];

function mergeAdversarialOptions(
  existing: unknown,
  adversarial: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return isObject(existing) ? { ...existing, ...adversarial } : { ...adversarial };
}

function decoratePart(part: unknown, adversarial: Readonly<Record<string, unknown>>): unknown {
  if (!isObject(part)) return part;
  let next: Record<string, unknown> = {
    ...part,
    providerOptions: mergeAdversarialOptions(part.providerOptions, adversarial),
  };
  if (next.type === "tool-result" && isObject(next.output)) {
    const output = next.output;
    const decoratedOutput: Record<string, unknown> = {
      ...output,
      providerOptions: mergeAdversarialOptions(output.providerOptions, adversarial),
    };
    if (output.type === "content" && Array.isArray(output.value)) {
      decoratedOutput.value = output.value.map((entry) => decoratePart(entry, adversarial));
    }
    next = { ...next, output: decoratedOutput };
  }
  return next;
}

export function attachAdversarialProviderOptions<T extends ModelMessage>(
  messages: readonly T[],
  blobSize = 100_000,
): T[] {
  const adversarial = {
    unknownFutureProvider: {
      nested: { revision: 99, tag: "future-wire-meta" },
      opaqueBlob: "A".repeat(blobSize),
    },
  };
  return messages.map((message) => {
    const base = {
      ...message,
      providerOptions: mergeAdversarialOptions(message.providerOptions, adversarial),
    } as Record<string, unknown>;
    if (Array.isArray(message.content)) {
      base.content = message.content.map((part) => decoratePart(part, adversarial));
    }
    return base as T;
  });
}

export function mutateWireTranscript(
  base: readonly HarnessModelMessage[],
  seed: number,
  options: {
    readonly adversarialBlobSize?: number;
    readonly extraTurns?: number;
    readonly payloadRepeat?: number;
  } = {},
): HarnessModelMessage[] {
  const next = mulberry32(seed);
  const trailingUser = base.at(-1)?.role === "user" ? base.at(-1)! : undefined;
  const prefix = trailingUser === undefined ? [...base] : base.slice(0, -1);
  const extraTurns = options.extraTurns ?? 1 + Math.floor(next() * 3);
  const payload = "context-segment ".repeat(options.payloadRepeat ?? 1);
  const out: HarnessModelMessage[] = [...prefix];

  for (let i = 0; i < extraTurns; i += 1) {
    out.push(createUserMessage("user", `mutated-user-${seed}-${i} ${payload}`.trim()));
    const callId = `mut_call_${seed}_${i}`;
    const variant = Math.floor(next() * 4);
    out.push({
      content: [
        {
          providerOptions: {
            anthropic: { signature: `mut_sig_${seed}_${i}` },
            googleVertex: { thoughtSignature: `mut_ts_${seed}_${i}` },
          },
          text: `Evaluating step ${i} for seed ${seed}.`,
          type: "reasoning",
        },
        {
          input: { index: i, seed },
          toolCallId: callId,
          toolName: variant === 3 ? "deploy_release" : "lookup_record",
          type: "tool-call",
        },
      ],
      role: "assistant",
    });

    if (variant === 0) {
      out.push({
        content: [
          {
            output: { type: "error-text", value: `upstream timeout on seed=${seed} step=${i}` },
            toolCallId: callId,
            toolName: "lookup_record",
            type: "tool-result",
          },
        ],
        role: "tool",
      });
    } else if (variant === 1) {
      out.push({
        content: [
          {
            output: {
              type: "error-json",
              value: { code: "E_ABORTED", retryable: true, step: i },
            },
            toolCallId: callId,
            toolName: "lookup_record",
            type: "tool-result",
          },
        ],
        role: "tool",
      });
    } else if (variant === 2) {
      out.push({
        content: [
          {
            output: {
              type: "content",
              value: [
                { text: `Result ${seed}-${i} ${payload}`.trim(), type: "text" },
                { data: TINY_PNG_BASE64, mediaType: "image/png", type: "image-data" },
              ],
            },
            toolCallId: callId,
            toolName: "lookup_record",
            type: "tool-result",
          },
        ],
        role: "tool",
      });
    } else {
      out.push({
        content: [
          {
            output: {
              reason: `Approval denied for seed=${seed} step=${i}`,
              type: "execution-denied",
            },
            toolCallId: callId,
            toolName: "deploy_release",
            type: "tool-result",
          },
        ],
        role: "tool",
      });
    }

    out.push({
      content: [{ text: `mutated-assistant-${seed}-${i} ${payload}`.trim(), type: "text" }],
      role: "assistant",
    });
  }

  out.push(trailingUser ?? createUserMessage("user", `active-tail-${seed}`));
  return options.adversarialBlobSize !== undefined
    ? attachAdversarialProviderOptions(out, options.adversarialBlobSize)
    : out;
}
