---
"eve": patch
---

Stage prepared `just-bash` sandbox templates into Vercel function outputs during `eve build` and store live sessions in a writable temporary directory when the function filesystem is read-only, so `JustBashSandbox` starts on Vercel without `SandboxTemplateNotProvisionedError`.

Thanks @kashifrayani for reporting this in #6479.
