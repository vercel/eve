import { describe, expect, it } from "vitest";

import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";

describe("loadAuthoredModuleNamespace path validation", () => {
  it.each([
    "//remote-host.example/share/module",
    "\\\\remote-host.example\\share\\module",
    "data:text/javascript,export default 1#",
    "file:///etc/passwd",
    "relative/module",
    "/tmp/bad\0module",
    "",
  ])("rejects non-absolute, UNC, or scheme-bearing import path %j", async (badPath) => {
    await expect(loadAuthoredModuleNamespace(badPath)).rejects.toThrow(
      "Expected an absolute filesystem path for authored module import",
    );
  });
});
