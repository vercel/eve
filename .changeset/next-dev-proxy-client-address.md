---
"eve": patch
---

`localDev()` on `eve dev` now refuses callers on other machines that reach it through the development proxy of `withEve` or the eve Vite, Nuxt, TanStack Start, and SvelteKit integrations, including when `EVE_BASE_URL` points an integration at an `eve dev` you started.

The eve Vite, TanStack Start, SvelteKit, and Nuxt dev servers also stop serving the project's `.eve` directory, which holds local session history, logs, traces, and uploaded attachments, while keeping Vite's default denied files.
