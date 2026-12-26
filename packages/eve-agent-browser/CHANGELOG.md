# @eve/agent-browser

## 0.5.0

Released 2026-12-22 · [Compare with 0.4.1](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.4.1...%40eve%2Fagent-browser%400.5.0)

### Dependencies

- Updated eve to 1.25.0.

## 0.4.1

Released 2026-12-13 · [Compare with 0.4.0](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.4.0...%40eve%2Fagent-browser%400.4.1)

### Bug Fixes

- Harden sandbox network policy leases, pre-read size limits, and command timeouts in `@eve/self-improvement` and `@eve/agent-browser`, pin `@eve/video` manifest protocols and catalog-driven capabilities, replace unsafe casts and regex claim settlement in `@eve/board`, and embed built-in computer-use and git scripts as raw asset imports. ([#7695](https://github.com/vercel/eve/pull/7695))

### Dependencies

- Updated eve to 1.12.0.

## 0.4.0

Released 2026-12-03 · [Compare with 0.3.0](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.3.0...%40eve%2Fagent-browser%400.4.0)

### Dependencies

- Updated eve to 1.7.0.

## 0.3.0

Released 2026-11-25 · [Compare with 0.2.1](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.2.1...%40eve%2Fagent-browser%400.3.0)

### Features

- Update `@eve/agent-browser` to use agent-browser 0.44.0 and its matching tool schemas.
  The default auto-install replaces older versions in the sandbox. A custom `installSpec` or `binary` must provide agent-browser 0.44.x. ([#6840](https://github.com/vercel/eve/pull/6840))

### Dependencies

- Updated eve to 1.5.0.

## 0.2.1

Released 2026-11-18 · [Compare with 0.2.0](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.2.0...%40eve%2Fagent-browser%400.2.1)

### Dependencies

- Updated eve to 1.1.0.

## 0.2.0

Released 2026-11-16 · [Compare with 0.1.0](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.1.0...%40eve%2Fagent-browser%400.2.0)

### Dependencies

- Updated eve to 1.0.1.

## 0.1.0

Released 2026-11-15 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fagent-browser%400.1.0)

### Features

- Add the experimental `@eve/agent-browser` extension for sandboxed browser automation backed by agent-browser.
  The package ports `@agent-browser/eve` with 42 browser tools, app-owned access settings, inline screenshots, per-tool overrides, and sandbox installation helpers. It targets agent-browser 0.41.1 and uses eve's environment preparation API. With content boundaries enabled, it preserves CLI boundary metadata and renders model-facing markers after screenshot filtering. The existing `extension/agent-browser` registry item now installs this package.
  Change imports from `@agent-browser/eve`, `@agent-browser/eve/tools`, and `@agent-browser/eve/sandbox` to the corresponding `@eve/agent-browser` entry points. Prepare sandbox templates with `VercelSandbox.environment({ prepare })` instead of `bootstrap`.
  Thanks @Railly for the upstream extension implementation. ([#5855](https://github.com/vercel/eve/pull/5855))

### Dependencies

- Updated eve to 1.0.0.

## 0.1.0-rc.1

Released 2026-11-09 · [Compare with 0.1.0-rc.0](https://github.com/vercel/eve/compare/%40eve%2Fagent-browser%400.1.0-rc.0...%40eve%2Fagent-browser%400.1.0-rc.1)

### Dependencies

- Updated eve to 1.0.0-rc.7.

## 0.1.0-rc.0

Released 2026-11-03 · [View commits](https://github.com/vercel/eve/commits/%40eve%2Fagent-browser%400.1.0-rc.0)

### Features

- Add the experimental `@eve/agent-browser` extension for sandboxed browser automation backed by agent-browser.
  The package ports `@agent-browser/eve` with 42 browser tools, app-owned access settings, inline screenshots, per-tool overrides, and sandbox installation helpers. It targets agent-browser 0.41.1 and uses eve's environment preparation API. With content boundaries enabled, it preserves CLI boundary metadata and renders model-facing markers after screenshot filtering. The existing `extension/agent-browser` registry item now installs this package.
  Change imports from `@agent-browser/eve`, `@agent-browser/eve/tools`, and `@agent-browser/eve/sandbox` to the corresponding `@eve/agent-browser` entry points. Prepare sandbox templates with `VercelSandbox.environment({ prepare })` instead of `bootstrap`.
  Thanks @Railly for the upstream extension implementation. ([#5855](https://github.com/vercel/eve/pull/5855))

### Dependencies

- Updated eve to 1.0.0-rc.3.
