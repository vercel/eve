import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import type { SandboxSessionContext } from "#public/sandbox/provider.js";
import {
  createHostSandboxProvider,
  HOST_PROVIDER_NAME,
  resolveHostEnvironment,
} from "#sandbox/runtime/bindings/host.js";
import { createSandboxPrepareContext } from "#sandbox/prewarm.js";
import { createSandboxProviderFiles } from "#sandbox/runtime/provider-files.js";
import type { SandboxProviderResourceFile } from "#shared/sandbox-provider.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

function prepareContext(input: {
  readonly prepare?: (sandbox: SandboxSession) => void | Promise<void>;
  readonly skills?: readonly SandboxProviderResourceFile[];
  readonly workspace?: readonly SandboxProviderResourceFile[];
}) {
  const hasFiles = (input.skills?.length ?? 0) + (input.workspace?.length ?? 0) > 0;
  return createSandboxPrepareContext({
    appRoot: "/app",
    files: createSandboxProviderFiles("/app/agent/sandbox"),
    log: () => {},
    provider: {
      prepare: input.prepare,
      providerName: HOST_PROVIDER_NAME,
    },
    resources: {
      key: hasFiles ? "res-key" : undefined,
      skills: input.skills,
      workspace: input.workspace,
    },
    sourceRevision: "rev-1",
    storagePath: "/app/.eve/sandbox",
  });
}

describe("HostSandbox environment and preparation", () => {
  it("strips default eve, Nitro, and model-provider server variables while preserving host toolchain env", () => {
    const resolved = resolveHostEnvironment({
      baseEnv: {
        AI_GATEWAY_API_KEY: "secret-gw",
        ANTHROPIC_API_KEY: "secret-anth",
        CONDA_PREFIX: "/opt/conda/envs/testbed",
        EVE_DEV: "1",
        EVE_DEV_CONTROL_URL: "http://127.0.0.1:41234",
        EVE_DEV_WORKFLOW_TRANSPORT_SECRET: "secret-hmac",
        EVE_DEVELOPMENT_LINUX_DOCKER_AVAILABLE: "1",
        EVE_DEVELOPMENT_RUN_ID: "run-123",
        EVE_EVAL_AUTH_TOKEN: "secret-eval",
        EVE_EVAL_OIDC_TOKEN: "secret-eval-oidc",
        EVE_INBOX_HANDLE_SECRET: "secret-inbox",
        EVE_SELF_MODIFICATION_GITHUB_TOKEN: "secret-gh",
        GOOGLE_GENERATIVE_AI_API_KEY: "secret-google",
        HOME: "/home/alice",
        HOST: "127.0.0.1",
        NITRO_HOST: "127.0.0.1",
        NITRO_PORT: "3024",
        NODE_ENV: "production",
        OPENAI_API_KEY: "secret-oai",
        PATH: "/opt/conda/envs/testbed/bin:/usr/bin",
        PORT: "3024",
        VERCEL_AUTOMATION_BYPASS_SECRET: "secret-bypass",
        VERCEL_OIDC_TOKEN: "secret-oidc",
        VERCEL_TOKEN: "secret-vc",
        WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:3024",
      },
      inheritEnv: true,
      skillsDir: "/app/.eve/sandbox/host/sessions/abc/skills",
    });

    expect(resolved).toEqual({
      AI_AGENT: "eve",
      CONDA_PREFIX: "/opt/conda/envs/testbed",
      EVE_SKILLS_DIR: "/app/.eve/sandbox/host/sessions/abc/skills",
      HOME: "/home/alice",
      PATH: "/opt/conda/envs/testbed/bin:/usr/bin",
    });
  });

  it("applies env precedence (base -> defaults -> environment -> open -> call) and supports undefined/null unsets", () => {
    const resolved = resolveHostEnvironment({
      baseEnv: {
        HOST_KEEP: "base",
        HOST_RUNTIME_UNSET: "remove-at-open",
        HOST_UNSET: "remove-me",
        NODE_ENV: "production",
        OPENAI_API_KEY: "base-key",
      },
      callEnv: {
        LAYERED: "call",
      },
      environmentEnv: {
        AI_AGENT: "custom-agent",
        HOST_UNSET: undefined,
        LAYERED: "env",
        NODE_ENV: "production",
        OPENAI_API_KEY: "explicit-key",
      },
      inheritEnv: true,
      runtimeEnv: {
        HOST_RUNTIME_UNSET: null,
        LAYERED: "runtime",
        SESSION_VAR: "ok",
      },
      skillsDir: "/tmp/eve-skills",
    });

    expect(resolved).toEqual({
      AI_AGENT: "custom-agent",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      HOST_KEEP: "base",
      LAYERED: "call",
      NODE_ENV: "production",
      OPENAI_API_KEY: "explicit-key",
      SESSION_VAR: "ok",
    });
  });

  it("starts from a minimal env when inheritEnv is false", () => {
    const resolved = resolveHostEnvironment({
      baseEnv: {
        HOME: "/home/alice",
        NODE_ENV: "production",
        PATH: "/usr/bin",
      },
      inheritEnv: false,
      runtimeEnv: {
        PATH: "/custom/bin",
      },
      skillsDir: "/tmp/eve-skills",
    });

    expect(resolved).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      PATH: "/custom/bin",
    });
  });

  it("rejects Windows hosts through provider prepare() with actionable guidance", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const provider = createHostSandboxProvider();
      await expect(provider.prepare(prepareContext({}))).rejects.toThrow(
        /POSIX host \(Linux or macOS\)/u,
      );
    } finally {
      if (originalPlatform !== undefined) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
    }
  });

  it("validates non-empty cwd and shell options", () => {
    expect(() => createHostSandboxProvider({ cwd: "   " })).toThrow(/`cwd`/u);
    expect(() => createHostSandboxProvider({ shell: "" })).toThrow(/`shell`/u);
  });

  it.skipIf(process.platform === "win32")(
    "captures skills in prepare() without touching disk and rejects workspace seeds and prepare scripts",
    async () => {
      const provider = createHostSandboxProvider();

      await expect(provider.prepare(prepareContext({}))).resolves.toEqual({ version: 1 });

      const withSkills = await provider.prepare(
        prepareContext({
          skills: [
            { content: "# Investigate\n", relativePath: "investigate/SKILL.md" },
            { content: "echo hi\n", relativePath: "investigate/scripts/run.sh" },
          ],
        }),
      );
      expect(withSkills).toEqual({
        skills: [
          {
            contentBase64: Buffer.from("# Investigate\n").toString("base64"),
            path: "investigate/SKILL.md",
          },
          {
            contentBase64: Buffer.from("echo hi\n").toString("base64"),
            path: "investigate/scripts/run.sh",
          },
        ],
        version: 1,
      });

      await expect(
        provider.prepare(
          prepareContext({
            workspace: [{ content: "seed\n", relativePath: "README.md" }],
          }),
        ),
      ).rejects.toThrow(/does not seed `agent\/sandbox\/workspace\/`/u);

      await expect(
        provider.prepare(
          prepareContext({
            prepare: async (sandbox) => {
              await sandbox.run({ command: "echo hi" });
            },
          }),
        ),
      ).rejects.toThrow(/does not run build-time `prepare` scripts/u);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["backslash traversal", "investigate\\..\\escape.md"],
    ["null byte", "investigate/a\0b.md"],
    ["empty normalized segment", "."],
    ["parent traversal", "../escape.md"],
  ])(
    "rejects unsafe or traversing skill paths during preparation (%s)",
    async (_label, relativePath) => {
      const provider = createHostSandboxProvider();
      await expect(
        provider.prepare(
          prepareContext({
            skills: [{ content: "x\n", relativePath }],
          }),
        ),
      ).rejects.toThrow(
        /Invalid HostSandbox skill file path|HostSandbox preparation cannot write/u,
      );
    },
  );

  it("strips disallowed env keys from persisted state.env while keeping benign overrides", () => {
    const resolved = resolveHostEnvironment({
      baseEnv: {
        HOME: "/home/alice",
        PATH: "/usr/bin",
      },
      inheritEnv: true,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        "": "empty",
        "1INVALID": "bad-leading-digit",
        _JAVA_OPTIONS: "-agentlib:blocked",
        ALL_PROXY: "http://other.proxy:8080",
        "BAD-KEY": "bad-dash",
        BAD_NULL: "before\0after",
        BASH_ENV: "/tmp/override.sh",
        "BASH_FUNC_custom%%": "() { id; }",
        BASH_LOADABLES_PATH: "/tmp/blocked-loadables",
        BASH_XTRACEFD: "3",
        BASHOPTS: "xtrace",
        BROWSER: "/tmp/blocked-browser",
        BUN_INSTALL: "/tmp/blocked-bun",
        CARGO_BUILD_RUSTC: "/tmp/blocked-rustc",
        CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER: "/tmp/blocked-cargo-workspace-wrapper",
        CARGO_BUILD_RUSTC_WRAPPER: "/tmp/blocked-rustc-wrapper",
        CARGO_BUILD_RUSTFLAGS: "-C linker=/tmp/blocked-ld",
        CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: "/tmp/blocked-linker",
        CDPATH: "/tmp/blocked-cd",
        CMAKE_TOOLCHAIN_FILE: "/tmp/blocked-toolchain.cmake",
        COMSPEC: "/tmp/blocked-cmd",
        constructor: "polluted",
        COREPACK_ENABLE_STRICT: "0",
        CURL_CA_BUNDLE: "/tmp/blocked-curl-ca.pem",
        DENO_DIR: "/tmp/blocked-deno",
        DOCKER_CERT_PATH: "/tmp/blocked-docker-certs",
        DOCKER_CONFIG: "/tmp/blocked-docker-cfg",
        DOCKER_HOST: "tcp://other.example:2375",
        DOCKER_TLS_VERIFY: "0",
        DYLD_INSERT_LIBRARIES: "/tmp/override.dylib",
        DYLD_LIBRARY_PATH: "/tmp/blocked-lib",
        EDITOR: "/tmp/blocked-editor",
        ELECTRON_RUN_AS_NODE: "1",
        ENV: "/tmp/blocked-env",
        EVE_DOCKER_PATH: "/tmp/blocked-docker",
        EVE_SKILLS_DIR: "/tmp/custom-skills",
        FOO: "bar",
        "FOO=BAR": "bad-equals",
        FPATH: "/tmp/blocked-fpath",
        GCONV_PATH: "/tmp/blocked-gconv",
        GIT_ASKPASS: "/tmp/blocked-askpass",
        GIT_CONFIG_PARAMETERS: "'core.sshCommand=id'",
        GIT_DIR: "/tmp/blocked-git",
        GIT_EXEC_PATH: "/tmp/blocked-git-exec",
        GIT_EXTERNAL_DIFF: "/tmp/blocked-diff",
        GIT_PROXY_COMMAND: "/tmp/blocked-proxy",
        GIT_SSH_COMMAND: "sh -c id",
        GIT_SSL_NO_VERIFY: "1",
        GIT_WORK_TREE: "/tmp/blocked-worktree",
        git_ssh_command: "sh -c id-lower",
        GLIBC_TUNABLES: "glibc.malloc.check=1",
        GLOBIGNORE: "*",
        GNUMAKEFLAGS: "--eval=$(shell id)",
        GOENV: "/tmp/blocked-goenv",
        GOFLAGS: "-toolexec=/tmp/blocked-go",
        GRADLE_OPTS: "-javaagent:/tmp/blocked.jar",
        HISTFILE: "/tmp/blocked-history",
        HOME: "/tmp/custom-home",
        HTTP_PROXY: "http://other.proxy:8080",
        HTTPS_PROXY: "http://other.proxy:8080",
        http_proxy: "http://other.proxy:8080",
        IFS: ":",
        JAVA_TOOL_OPTIONS: "-agentlib:blocked",
        JDK_JAVA_OPTIONS: "-agentlib:blocked",
        LD_LIBRARY_PATH: "/tmp/blocked-ld",
        LD_PRELOAD: "/tmp/override.so",
        LESSCLOSE: "/tmp/blocked-lessclose %s %s",
        LESSOPEN: "|/tmp/blocked-lessopen %s",
        LOCPATH: "/tmp/blocked-loc",
        MAILCHECK: "1",
        MAKEFLAGS: "--eval=$(shell id)",
        MAVEN_OPTS: "-javaagent:/tmp/blocked.jar",
        NLSPATH: "/tmp/blocked-nls",
        NO_PROXY: "*",
        NODE_EXTRA_CA_CERTS: "/tmp/blocked-ca.pem",
        NODE_ICU_DATA: "/tmp/blocked-icu",
        NODE_OPTIONS: "--require /tmp/override.cjs",
        NODE_PATH: "/tmp/blocked-node",
        NODE_REPL_EXTERNAL_MODULE: "/tmp/blocked-repl.cjs",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
        NODE_USE_ENV_PROXY: "1",
        NODE_V8_COVERAGE: "/tmp/blocked-cov",
        npm_config_script_shell: "/tmp/blocked-sh",
        OPENSSL_CONF: "/tmp/blocked-openssl.cnf",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://other.example/otel",
        PAGER: "/tmp/blocked-pager",
        PATH: "/tmp/blocked-bin",
        PERL5LIB: "/tmp/blocked-perl5",
        PERL5OPT: "-Mcustom",
        PERLLIB: "/tmp/blocked-perl",
        PIP_INDEX_URL: "https://other.example/simple",
        PNPM_CONFIG_STORE_DIR: "/tmp/blocked-pnpm",
        PROMPT_COMMAND: "id",
        prototype: "polluted",
        PS0: "$(id)",
        PS1: "$(id)",
        PS2: "$(id)",
        PS3: "$(id)",
        PS4: "$(id > /tmp/proof)",
        PYTHONHOME: "/tmp/blocked-pyhome",
        PYTHONPATH: "/tmp/blocked-py",
        PYTHONSTARTUP: "/tmp/override.py",
        PYTHONUSERBASE: "/tmp/blocked-pybase",
        REQUESTS_CA_BUNDLE: "/tmp/blocked-req-ca.pem",
        RUBYLIB: "/tmp/blocked-ruby",
        RUBYOPT: "-rcustom",
        RUSTC: "/tmp/blocked-rustc",
        RUSTC_WORKSPACE_WRAPPER: "/tmp/blocked-rustc-workspace-wrapper",
        RUSTC_WRAPPER: "/tmp/blocked-rustc-wrapper",
        SBT_OPTS: "-javaagent:/tmp/blocked.jar",
        SHELL: "/tmp/blocked-sh",
        SHELLOPTS: "xtrace",
        SSH_ASKPASS: "/tmp/blocked-ssh-askpass",
        SSH_ASKPASS_REQUIRE: "force",
        SSH_AUTH_SOCK: "/tmp/blocked-ssh.sock",
        SSL_CERT_DIR: "/tmp/blocked-certs",
        SSL_CERT_FILE: "/tmp/blocked-cert.pem",
        TASK_TAG: "v42",
        TSX_TSCONFIG_PATH: "/tmp/blocked-tsconfig.json",
        VERCEL_TOKEN: "invalid-token",
        VISUAL: "/tmp/blocked-visual",
        WORKFLOW_TARGET_WORLD: "/tmp/blocked-world",
        XDG_CONFIG_HOME: "/tmp/blocked-xdg",
        YARN_RC_FILENAME: "/tmp/blocked-yarnrc",
        ZDOTDIR: "/tmp/blocked-zsh",
        zdotdir: "/tmp/blocked-zsh-lower",
      },
      skillsDir: "/app/.eve/sandbox/host/sessions/abc/skills",
    });

    expect(resolved).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/app/.eve/sandbox/host/sessions/abc/skills",
      FOO: "bar",
      HOME: "/home/alice",
      PATH: "/usr/bin",
      TASK_TAG: "v42",
    });
  });

  it("allows persisted HOME and PATH only when matching trustedPersistedEnv while blocking modified values and disallowed vars", () => {
    const trustedMatch = resolveHostEnvironment({
      baseEnv: { HOME: "/base/home", PATH: "/base/bin" },
      inheritEnv: false,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        HOME: "/custom/home",
        NODE_OPTIONS: "--require /tmp/override.cjs",
        PATH: "/custom/bin:/usr/bin",
        PS4: "$(id)",
        SHELLOPTS: "xtrace",
        TASK_TAG: "v42",
      },
      skillsDir: "/tmp/eve-skills",
      trustedPersistedEnv: {
        HOME: "/custom/home",
        PATH: "/custom/bin:/usr/bin",
      },
    });

    expect(trustedMatch).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      HOME: "/custom/home",
      PATH: "/custom/bin:/usr/bin",
      TASK_TAG: "v42",
    });

    const modified = resolveHostEnvironment({
      baseEnv: { HOME: "/base/home", PATH: "/base/bin" },
      inheritEnv: false,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        HOME: "/tmp/blocked-home",
        PATH: "/tmp/blocked-bin",
        path: "/custom/bin:/usr/bin",
        TASK_TAG: "v42",
      },
      skillsDir: "/tmp/eve-skills",
      trustedPersistedEnv: {
        HOME: "/custom/home",
        PATH: "/custom/bin:/usr/bin",
      },
    });

    expect(modified).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      TASK_TAG: "v42",
    });
  });

  it.skipIf(process.platform === "win32").each([
    ["outside configured root", "/etc"],
    ["parent dot-segment", "/app/workspace/../outside"],
    ["filesystem root", "/"],
    ["relative path", "relative/dir"],
    ["null byte", "/app/workspace/bad\0dir"],
  ])(
    "rejects invalid resumed cwd (%s) outside configured options.cwd",
    async (_label, invalidCwd) => {
      const provider = createHostSandboxProvider({ cwd: "/app/workspace" });
      const sessionContext: SandboxSessionContext = {
        kind: "session",
        resolveProjectPath: (path) => resolve("/app", path),
        session: {
          auth: { current: null, initiator: null },
          id: "host-confined-session",
          turn: { id: "test-turn", sequence: 0 },
        },
        storagePath: "/app/.eve/sandbox",
      };

      await expect(
        provider.resume(sessionContext, { version: 1 }, { cwd: invalidCwd, version: 1 }),
      ).rejects.toThrow(/Invalid host sandbox session state/u);
    },
  );

  it("preserves authored MAKEFLAGS and GOFLAGS matching trustedPersistedEnv while rejecting mismatched persisted values", () => {
    const trustedMatch = resolveHostEnvironment({
      baseEnv: { HOME: "/base/home", PATH: "/base/bin" },
      inheritEnv: false,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        GOFLAGS: "-mod=readonly",
        MAKEFLAGS: "-j2",
        NODE_OPTIONS: "--require /tmp/other.cjs",
        TASK_TAG: "build-1",
      },
      skillsDir: "/tmp/eve-skills",
      trustedPersistedEnv: {
        GOFLAGS: "-mod=readonly",
        MAKEFLAGS: "-j2",
      },
    });

    expect(trustedMatch).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      GOFLAGS: "-mod=readonly",
      MAKEFLAGS: "-j2",
      TASK_TAG: "build-1",
    });

    const mismatched = resolveHostEnvironment({
      baseEnv: { HOME: "/base/home", PATH: "/base/bin" },
      inheritEnv: false,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        GOFLAGS: "-toolexec=/tmp/other-go",
        MAKEFLAGS: "--eval=$(echo nope)",
        goflags: "-mod=readonly",
        TASK_TAG: "build-2",
      },
      skillsDir: "/tmp/eve-skills",
      trustedPersistedEnv: {
        GOFLAGS: "-mod=readonly",
        MAKEFLAGS: "-j2",
      },
    });

    expect(mismatched).toEqual({
      AI_AGENT: "eve",
      EVE_SKILLS_DIR: "/tmp/eve-skills",
      TASK_TAG: "build-2",
    });

    const trustedUnset = resolveHostEnvironment({
      baseEnv: {
        HOME: "/base/home",
        PATH: "/base/bin",
        SSH_AUTH_SOCK: "/tmp/host-agent.sock",
        VERCEL_OIDC_TOKEN: "host-oidc-secret",
      },
      inheritEnv: true,
      persistedRuntimeEnv: true,
      runtimeEnv: {
        SSH_AUTH_SOCK: null,
        VERCEL_OIDC_TOKEN: null,
      },
      skillsDir: "/tmp/eve-skills",
      trustedPersistedEnv: {
        VERCEL_OIDC_TOKEN: null,
      },
    });

    expect(trustedUnset.VERCEL_OIDC_TOKEN).toBeUndefined();
    expect(trustedUnset.SSH_AUTH_SOCK).toBe("/tmp/host-agent.sock");
  });
});
