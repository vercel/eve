---
"eve": patch
---

Fix `HostSandbox` failing every session in `eve dev` when the agent has skills, with "HostSandbox connects directly to an existing host directory and does not seed `agent/sandbox/workspace/` files into it". Sandbox fast paths registered by an authored provider are now visible to template prep when `eve dev` loads the sandbox runtime twice.
