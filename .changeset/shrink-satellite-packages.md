---
"@eve/self-improvement": patch
"@eve/board": patch
"@eve/agent-desktop": patch
"@eve/recall": patch
"@eve/agent-browser": patch
---

Collapse redundant layers across the satellite extension packages without changing agent behavior.

Board's watch and claim code now shares one slot-based renewal engine and a dependency-free protocol module, custom-skills builds every change from one plan instead of a plan/apply pair, agent-desktop and computer-use derive their tool surfaces from declarative catalogs, and agent-browser, code, git, recall, and self-improvement merge single-caller modules and duplicate shell/result plumbing.
