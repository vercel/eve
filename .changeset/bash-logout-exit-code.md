---
"eve": patch
---

Keep a failing `~/.bash_logout` in a custom Vercel Sandbox image from changing the exit code of `sandbox.run()` and `spawn()`.

Commands still see the login environment, but a plain Bash now runs them, so an `exit` no longer sources the logout file. Before, Ubuntu's default `.bash_logout` turned `set -e; exit 0` into exit 1 and hid the real code of `exit 3`.

Thanks @cfleissner-evisions for reporting this in #7892.
