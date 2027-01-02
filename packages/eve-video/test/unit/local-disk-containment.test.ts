import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { localDisk } from "../../extension/lib/storage/local-disk.ts";

const SIG = new AbortController().signal;
const PAYLOAD = new Uint8Array([0x00, 0x01, 0x02, 0x03]);

describe("localDisk root permissions and symlink containment", () => {
  test("enforces 0700 on default tmpdir root and rejects symlinked or foreign-owned roots on POSIX", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX permissions and symlink checks only");
      return;
    }
    const sandbox = await mkdtemp(join(tmpdir(), "eve-video-default-root-"));
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = sandbox;
    try {
      const storage = localDisk();
      await storage.put({
        data: PAYLOAD,
        filename: "clip.mp4",
        key: "clip.mp4",
        mediaType: "video/mp4",
        signal: SIG,
      });
      const defaultRoot = join(sandbox, "eve-videos");
      const info = await lstat(defaultRoot);
      assert.equal(info.mode & 0o077, 0);

      await chmod(defaultRoot, 0o755);
      const loaded = await storage.get!({ key: "clip.mp4", signal: SIG });
      assert.deepEqual(loaded?.data, PAYLOAD);
      assert.equal((await lstat(defaultRoot)).mode & 0o077, 0);

      await rm(defaultRoot, { force: true, recursive: true });
      const outside = join(sandbox, "outside");
      await mkdir(outside, { mode: 0o700 });
      await symlink(outside, defaultRoot);
      await assert.rejects(
        () => storage.get!({ key: "clip.mp4", signal: SIG }),
        /must be a real directory/u,
      );

      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const foreign = localDisk({ directory: "/" });
        await assert.rejects(
          () => foreign.get!({ key: "clip.mp4", signal: SIG }),
          /not owned by the current user/u,
        );
      }
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(sandbox, { force: true, recursive: true });
    }
  });

  test("blocks file and directory symlink escapes on put, get, delete, and list", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX symlink checks only");
      return;
    }
    const sandbox = await mkdtemp(join(tmpdir(), "eve-video-symlink-"));
    const root = join(sandbox, "store");
    const outsideDir = join(sandbox, "outside");
    const outsideFile = join(outsideDir, "secret.mp4");
    try {
      await mkdir(outsideDir, { mode: 0o700 });
      await writeFile(outsideFile, "do-not-touch");
      await mkdir(root, { mode: 0o700 });
      await symlink(outsideFile, join(root, "linked-file.mp4"));
      await symlink(outsideDir, join(root, "linked-dir"));

      const storage = localDisk({ directory: root });

      await assert.rejects(() => storage.get!({ key: "linked-file.mp4", signal: SIG }), TypeError);
      await assert.rejects(
        () =>
          storage.put({
            data: PAYLOAD,
            filename: "linked-file.mp4",
            key: "linked-file.mp4",
            mediaType: "video/mp4",
            signal: SIG,
          }),
        TypeError,
      );
      await assert.rejects(
        () => storage.delete!({ key: "linked-file.mp4", signal: SIG }),
        TypeError,
      );

      await assert.rejects(
        () => storage.get!({ key: "linked-dir/secret.mp4", signal: SIG }),
        TypeError,
      );
      await assert.rejects(
        () =>
          storage.put({
            data: PAYLOAD,
            filename: "new.mp4",
            key: "linked-dir/sub/new.mp4",
            mediaType: "video/mp4",
            signal: SIG,
          }),
        TypeError,
      );
      await assert.rejects(
        () => storage.delete!({ key: "linked-dir/secret.mp4", signal: SIG }),
        TypeError,
      );
      await assert.rejects(() => storage.list!({ prefix: "linked-dir/", signal: SIG }), TypeError);

      await storage.put({
        data: PAYLOAD,
        filename: "real.mp4",
        key: "real.mp4",
        mediaType: "video/mp4",
        signal: SIG,
      });
      const listed = await storage.list!({ signal: SIG });
      assert.deepEqual(
        listed.entries.map((entry) => entry.key),
        ["real.mp4"],
      );
      const readBack = await storage.get!({ key: "real.mp4", signal: SIG });
      assert.deepEqual(readBack?.data, PAYLOAD);

      assert.equal(await readFile(outsideFile, "utf8"), "do-not-touch");
    } finally {
      await rm(sandbox, { force: true, recursive: true });
    }
  });
});
