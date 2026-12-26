---
"eve": minor
---

Switch experimental harness context snapshots (`getHistory`, `getTasks`, `getModel`, `getTools`, `getNamespaces`, `getToolDirectory`, `getInstructions`, `getPromptMessages`, and `getEstimatedInputTokens`) to lazy async getters, narrow `HarnessTurnContext` and `HarnessRequestContext` to their minimal inputs, and evaluate model selection, tools, instructions, announcements, and turn context concurrently from step start.
