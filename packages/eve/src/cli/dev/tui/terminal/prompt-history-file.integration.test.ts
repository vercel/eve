import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { MockScreen, MockUserInput } from "#testing/tui/mock-terminal.js";

import { TerminalRenderer } from "../terminal-renderer.js";
import {
  loadPromptHistoryFile,
  PROMPT_HISTORY_DIR_MODE,
  PROMPT_HISTORY_FILE_MODE,
  PromptHistoryFileWriter,
} from "./prompt-history-file.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "eve-tui-history-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("prompt history file persistence", () => {
  it("creates private permissions and tightens pre-existing wide permissions on load", async () => {
    const root = await makeTempDir();
    const freshPath = join(root, "fresh", "tui-history.jsonl");
    const freshLoaded = loadPromptHistoryFile(freshPath);
    expect(freshLoaded.existed).toBe(false);

    const writer = new PromptHistoryFileWriter(freshPath, freshLoaded);
    writer.append("first prompt", ["first prompt"]);
    await writer.flush();

    if (process.platform !== "win32") {
      expect((await stat(join(root, "fresh"))).mode & 0o777).toBe(PROMPT_HISTORY_DIR_MODE);
      expect((await stat(freshPath)).mode & 0o777).toBe(PROMPT_HISTORY_FILE_MODE);
    }

    const legacyDir = join(root, "legacy");
    const legacyPath = join(legacyDir, "tui-history.jsonl");
    await mkdir(legacyDir, { mode: 0o755, recursive: true });
    await writeFile(legacyPath, `${JSON.stringify("secret token")}\n`, {
      encoding: "utf8",
      mode: 0o644,
    });
    if (process.platform !== "win32") {
      await chmod(legacyDir, 0o755);
      await chmod(legacyPath, 0o644);
    }

    const legacyLoaded = loadPromptHistoryFile(legacyPath);
    expect(legacyLoaded.entries).toEqual(["secret token"]);
    const legacyWriter = new PromptHistoryFileWriter(legacyPath, legacyLoaded);
    await legacyWriter.flush();

    if (process.platform !== "win32") {
      expect((await stat(legacyDir)).mode & 0o777).toBe(PROMPT_HISTORY_DIR_MODE);
      expect((await stat(legacyPath)).mode & 0o777).toBe(PROMPT_HISTORY_FILE_MODE);
    }
  });

  it("bounds startup reads to the tail and compacts oversized history on load and write", async () => {
    const root = await makeTempDir();
    const historyPath = join(root, "eve", "tui-history.jsonl");
    await mkdir(join(root, "eve"), { recursive: true });

    const initialLines = Array.from({ length: 260 }, (_, index) =>
      JSON.stringify(`prompt-${String(index).padStart(3, "0")}-${"x".repeat(40)}`),
    );
    await writeFile(historyPath, `${initialLines.join("\n")}\n`, "utf8");

    const loaded = loadPromptHistoryFile(historyPath, 1_200);
    expect(loaded.existed).toBe(true);
    expect(loaded.needsCompaction).toBe(true);
    expect(loaded.entries.length).toBeGreaterThan(0);
    expect(loaded.entries.length).toBeLessThan(30);
    expect(loaded.entries.at(-1)).toBe(`prompt-259-${"x".repeat(40)}`);

    const writer = new PromptHistoryFileWriter(historyPath, loaded, {
      compactLines: 5,
      maxBytes: 1_200,
    });
    await writer.flush();

    const compactedOnLoad = (await readFile(historyPath, "utf8")).trim().split("\n");
    expect(compactedOnLoad).toHaveLength(loaded.entries.length);

    const history = [...loaded.entries];
    for (let i = 0; i < 6; i += 1) {
      const next = `new-${i}`;
      history.push(next);
      writer.append(next, history);
    }
    await writer.flush();

    const afterWrites = loadPromptHistoryFile(historyPath);
    expect(afterWrites.entries.at(-1)).toBe("new-5");
    expect(afterWrites.lineCount).toBeLessThanOrEqual(200);
  });

  it("does not read or write disk history when captureForeignOutput is true on a non-stdout screen", async () => {
    const root = await makeTempDir();
    const previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = root;
    const historyDir = join(root, "eve");
    const historyPath = join(historyDir, "tui-history.jsonl");
    await mkdir(historyDir, { recursive: true });
    await writeFile(historyPath, `${JSON.stringify("existing user prompt")}\n`, "utf8");

    const screen = new MockScreen({ columns: 100, rows: 30 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      captureForeignOutput: true,
      input,
      output: screen,
    });

    try {
      const read = renderer.readInput();
      input.type("mock screen prompt");
      input.enter();
      expect(await read).toEqual({ text: "mock screen prompt", type: "submit" });

      const diskContent = await readFile(historyPath, "utf8");
      expect(diskContent).toBe(`${JSON.stringify("existing user prompt")}\n`);
    } finally {
      renderer.shutdown();
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
    }
  });
});
