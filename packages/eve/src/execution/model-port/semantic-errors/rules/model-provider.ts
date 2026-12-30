import { CONTEXT_OVERFLOW_RE, IMAGE_REJECTION_RE } from "#execution/model-port/call/errors.js";
import {
  allOf,
  anyOf,
  codeIs,
  messageMatches,
  nameIs,
  type SemanticErrorRule,
  statusCodeIs,
  typeIs,
} from "../rule.js";

const isImageRejectionLink = /*#__PURE__*/ allOf(
  /*#__PURE__*/ statusCodeIs(400, 413, 422),
  (link) => IMAGE_REJECTION_RE.test(`${link.message} ${link.bodyMessage ?? ""}`),
);

const isContextOverflowLink = /*#__PURE__*/ anyOf(
  /*#__PURE__*/ codeIs("context_length_exceeded"),
  /*#__PURE__*/ allOf(
    /*#__PURE__*/ statusCodeIs(400, 413),
    /*#__PURE__*/ messageMatches(CONTEXT_OVERFLOW_RE),
  ),
);

export const MODEL_PROVIDER_RULES: readonly SemanticErrorRule[] = [
  {
    id: "model-context-overflow",
    name: "Model context window exceeded",
    tags: ["model-provider", "recoverable"],
    when: isContextOverflowLink,
    message: "The request exceeds the model's context window.",
    hint: "Send a shorter message or start a new session. If this repeats, lower `compaction.threshold` in `agent.ts` so compaction runs sooner, or shorten the agent's instructions, tools, or memory.",
  },
  {
    id: "model-image-rejected",
    name: "Model provider rejected image input",
    tags: ["model-provider", "recoverable"],
    when: isImageRejectionLink,
    message: "The model provider rejected one or more images in the request.",
    hint: "Resize or remove the image and try again.",
  },
  {
    id: "anthropic-credit-exhausted",
    name: "Anthropic credit balance exhausted",
    tags: ["model-provider", "recoverable"],
    when: /*#__PURE__*/ allOf(
      /*#__PURE__*/ statusCodeIs(400),
      /*#__PURE__*/ typeIs("invalid_request_error"),
      (link) =>
        /^Your credit balance is too low to access the Anthropic API(?:[.!]|$)/i.test(
          (link.bodyMessage ?? link.message).trim(),
        ),
    ),
    message: "The Anthropic account used for this request is out of credits.",
    hint: "Add credits to the Anthropic account, then retry in this session.",
  },
  {
    id: "model-provider-api-key-missing",
    name: "Model provider API key missing",
    tags: ["model-provider", "config"],
    when: /*#__PURE__*/ anyOf(
      /*#__PURE__*/ nameIs("LoadAPIKeyError", "AI_LoadAPIKeyError"),
      /*#__PURE__*/ messageMatches(/API key is missing/i),
    ),
    message: "The model provider could not load an API key.",
    hint: "Export the provider's API key environment variable (for example `AI_GATEWAY_API_KEY` or `OPENAI_API_KEY`) and try again.",
  },
  {
    id: "empty-model-response",
    name: "Empty model response",
    tags: ["model-provider", "transient"],
    when: /*#__PURE__*/ nameIs("EmptyModelResponseError"),
    message: (link) => link.message,
  },
  {
    id: "model-response-content-filtered",
    name: "Model response filtered",
    tags: ["model-provider", "recoverable", "refused"],
    when: /*#__PURE__*/ nameIs("ContentFilteredModelResponseError"),
    message: "The model provider filtered this response.",
    hint: "Review the request and its context against your model provider's content policy.",
  },
  {
    id: "model-request-cyber-policy-refused",
    name: "Model request refused",
    tags: ["model-provider", "recoverable", "refused"],
    when: /*#__PURE__*/ codeIs("cyber_policy"),
    message: "The model provider refused this request for possible cybersecurity risk.",
    hint: "Review the request against your model provider's usage policies.",
  },
  {
    id: "model-request-bio-policy-refused",
    name: "Model request refused",
    tags: ["model-provider", "recoverable", "refused"],
    when: /*#__PURE__*/ codeIs("bio_policy"),
    message: "The model provider refused this request for possible biological risk.",
    hint: "Review the request against your model provider's usage policies.",
  },
  {
    id: "model-request-invalid-prompt-refused",
    name: "Model request refused",
    tags: ["model-provider", "recoverable", "refused"],
    when: /*#__PURE__*/ codeIs("invalid_prompt"),
    message: "The model provider refused this request for a possible usage policy violation.",
    hint: "Review the request against your model provider's usage policies.",
  },
  {
    id: "model-request-content-filter-refused",
    name: "Model request refused",
    tags: ["model-provider", "recoverable", "refused"],
    when: /*#__PURE__*/ codeIs("content_filter"),
    message: "The model provider's content filter blocked this request.",
    hint: "Review the request and its context against your model provider's content policy.",
  },
  {
    id: "model-capability-unsupported",
    name: "Model capability not supported",
    tags: ["model-provider"],
    when: /*#__PURE__*/ nameIs("AI_UnsupportedFunctionalityError"),
    message:
      "The selected model does not support a capability this agent uses (a tool type, modality, or feature).",
    hint: "Remove the unsupported tool or switch to a model that supports it.",
  },
];
