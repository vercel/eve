---
"@eve/self-improvement": minor
---

Let hosts decide who may run self-improvement, so no person's identity has to be committed to source. A new `authorize` callback replaces the single `owner` check for `self-improvement__cycle`, `status`, and `doctor`, in any conversation the host allows, and `owner` is now optional. `self-improvement__cycle` takes an `hours` window (default 24, up to the observation retention or 168), and reports include the analyzed `window`. Delegated coordinator, analyst, and maintainer sessions continue only for the person whose request started the cycle, the configured owner, or the app schedule.
