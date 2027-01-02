---
"eve": minor
---

Add `{ inherit: "parent" }` and `sandbox?: "shared" | "isolated"` (`ChildSandboxMode`) to `OpenChildSessionOptions`, and propagate serializable `childMetadata` into `SessionFrame.session.childMetadata` (`defineHarness` stages) and `SandboxSelectorContext.child.metadata`.
