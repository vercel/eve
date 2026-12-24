---
"eve": patch
---

Login-shell commands in Vercel, Docker, and Host sandboxes no longer lose their exit code when a custom image has a failing `~/.bash_logout` script.
