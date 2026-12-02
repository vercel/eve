---
"eve": patch
---

Improve `eve init` discoverability and reliability: direct new projects to run `eve init <name> --non-interactive` first in the package description, README, CLI help, and docs; allow `eve init` to run from directories whose `package.json` already depends on `eve` without agent files; and fall back to `npm` when `pnpm` is unavailable and no package manager is specified.
