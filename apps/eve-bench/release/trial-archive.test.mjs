import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import {
  ArchiveRejectedError,
  extractTrialArchive,
  MAX_ARCHIVE_ENTRIES,
  memberRelativePath,
} from "./trial-archive.mjs";
import { trialArchiveSink } from "./action-runner.mjs";

const exec = promisify(execFile);

/** Minimal ustar writer for hostile fixtures the system tar would refuse to create. */
function tarEntry({ name, type = "0", content = "", linkname = "", prefix = "", gnu = false }) {
  const header = Buffer.alloc(512);
  const body = Buffer.from(content);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write(linkname, 157, 100, "utf8");
  if (gnu) {
    // Old GNU layout (GNU tar's default): different magic, and atime/ctime where POSIX keeps the prefix.
    header.write("ustar  \0", 257);
    header.write("15027345140\0", 345);
  } else {
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(prefix, 345, 155, "utf8");
  }
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}
const tarball = (...entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
const longName = (name, content) =>
  Buffer.concat([
    tarEntry({ name: "././@LongLink", type: "L", content: `${name}\0` }),
    tarEntry({ name: name.slice(0, 100), content }),
  ]);

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "eve-trial-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("member paths must be relative, clean, and rooted at <task>/<attempt>", () => {
  assert.equal(memberRelativePath("fix-git/1/agent.log", "fix-git"), "agent.log");
  assert.equal(
    memberRelativePath("fix-git/1/agent/events.ndjson", "fix-git"),
    "agent/events.ndjson",
  );
  assert.equal(memberRelativePath("fix-git/", "fix-git"), null);
  assert.equal(memberRelativePath("fix-git/1/", "fix-git"), null);
  for (const path of [
    "/etc/passwd",
    "fix-git/1/../../x",
    "fix-git/../fix-git/1/a",
    "other/1/a",
    "fix-git/x/a",
    "fix-git//1/a",
    "fix-git/1/./a",
    "fix-git/1/a\0b",
  ]) {
    assert.throws(() => memberRelativePath(path, "fix-git"), ArchiveRejectedError, path);
  }
});

test("GNU tar archives (the sandbox's format) extract, and GNU time fields are not read as a path prefix", async (t) => {
  const dir = await workspace(t);
  const archive = tarball(
    tarEntry({ name: "fix-git/", type: "5", gnu: true }),
    tarEntry({ name: "fix-git/1/", type: "5", gnu: true }),
    tarEntry({ name: "fix-git/1/agent.log", content: "gnu\n", gnu: true }),
  );
  const sink = trialArchiveSink(join(dir, "trials"));
  assert.deepEqual(await sink({ harness: "pi", task: "fix-git", attempt: 1 }, archive), {
    archived: true,
  });
  assert.equal(await readFile(join(dir, "trials/pi/fix-git/1/agent.log"), "utf8"), "gnu\n");
});

test("a normal system tar archive extracts identically, including nested directories", async (t) => {
  const dir = await workspace(t);
  await mkdir(join(dir, "src/fix-git/1/agent"), { recursive: true });
  await writeFile(join(dir, "src/fix-git/1/agent.log"), "hello\nworld\n");
  await writeFile(join(dir, "src/fix-git/1/agent/events.ndjson"), "{}\n");
  await writeFile(join(dir, "src/fix-git/1/verifier.log"), "FAIL\n");
  // macOS bsdtar adds AppleDouble `._` members unless told otherwise; the sandbox runs GNU tar.
  await exec("tar", ["-czf", join(dir, "a.tgz"), "-C", join(dir, "src"), "fix-git"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const archive = await readFile(join(dir, "a.tgz"));
  const sink = trialArchiveSink(join(dir, "trials"));
  assert.deepEqual(await sink({ harness: "eve", task: "fix-git", attempt: 2 }, archive), {
    archived: true,
  });
  assert.equal(
    await readFile(join(dir, "trials/eve/fix-git/2/agent.log"), "utf8"),
    "hello\nworld\n",
  );
  assert.equal(
    await readFile(join(dir, "trials/eve/fix-git/2/agent/events.ndjson"), "utf8"),
    "{}\n",
  );
  assert.equal(await readFile(join(dir, "trials/eve/fix-git/2/verifier.log"), "utf8"), "FAIL\n");
  assert.deepEqual(
    (await readdir(join(dir, "trials/eve/fix-git"))).sort(),
    ["2"],
    "no partial directories remain",
  );
  // Re-extracting replaces the previous copy instead of writing through it.
  assert.deepEqual(await sink({ harness: "eve", task: "fix-git", attempt: 2 }, archive), {
    archived: true,
  });
  assert.deepEqual((await readdir(join(dir, "trials/eve/fix-git"))).sort(), ["2"]);
});

test("GNU long names and pax path records are honoured", async (t) => {
  const dir = await workspace(t);
  const deep = `fix-git/1/${"very-long-directory-name-".repeat(5)}/agent.log`;
  const archive = tarball(longName(deep, "long\n"));
  await extractTrialArchive(archive, { task: "fix-git", destination: join(dir, "out") });
  assert.equal(await readFile(join(dir, "out", deep.slice("fix-git/1/".length)), "utf8"), "long\n");
  const pax = `${"path=fix-git/1/from-pax.log".length + 4} path=fix-git/1/from-pax.log\n`;
  const paxArchive = tarball(
    tarEntry({ name: "PaxHeader/x", type: "x", content: pax }),
    tarEntry({ name: "fix-git/1/ignored", content: "pax\n" }),
  );
  await extractTrialArchive(paxArchive, { task: "fix-git", destination: join(dir, "pax") });
  assert.equal(await readFile(join(dir, "pax/from-pax.log"), "utf8"), "pax\n");
  await assert.rejects(access(join(dir, "pax/ignored")), { code: "ENOENT" });
});

test("gzip bombs are rejected with a note and leave no output", async (t) => {
  const dir = await workspace(t);
  const bomb = gzipSync(Buffer.alloc(300 * 1024 * 1024));
  assert.ok(bomb.length < 1024 * 1024, "the fixture is small when compressed");
  const sink = trialArchiveSink(join(dir, "trials"));
  assert.deepEqual(await sink({ harness: "eve", task: "fix-git", attempt: 1 }, bomb), {
    archived: false,
    note: "trial archive rejected: expanded size exceeds 268435456 bytes",
  });
  await assert.rejects(access(join(dir, "trials")), { code: "ENOENT" });
  assert.deepEqual(
    await sink({ harness: "eve", task: "fix-git", attempt: 1 }, Buffer.from("not gzip")),
    { archived: false, note: "trial archive rejected: archive is not valid gzip" },
  );
});

test("symlinks, hardlinks, devices, and other special members are skipped, never created", async (t) => {
  const cases = [
    [
      "symlink",
      tarEntry({ name: "fix-git/1/agent.log", type: "2", linkname: "/etc/passwd" }),
      "agent.log",
    ],
    [
      "hardlink",
      tarEntry({ name: "fix-git/1/agent.log", type: "1", linkname: "fix-git/1/other" }),
      "agent.log",
    ],
    ["char device", tarEntry({ name: "fix-git/1/dev", type: "3" }), "dev"],
    ["fifo", tarEntry({ name: "fix-git/1/pipe", type: "6" }), "pipe"],
  ];
  for (const [name, special, file] of cases) {
    const dir = await workspace(t);
    const sink = trialArchiveSink(join(dir, "trials"));
    const archive = tarball(tarEntry({ name: "fix-git/1/ok.log", content: "fine\n" }), special);
    assert.deepEqual(
      await sink({ harness: "opencode", task: "fix-git", attempt: 1 }, archive),
      { archived: true, note: "skipped 1 link or special member(s)" },
      name,
    );
    assert.equal(
      await readFile(join(dir, "trials/opencode/fix-git/1/ok.log"), "utf8"),
      "fine\n",
      `${name}: regular files still extract`,
    );
    await assert.rejects(
      access(join(dir, "trials/opencode/fix-git/1", file)),
      { code: "ENOENT" },
      `${name}: nothing is created for the special member`,
    );
  }
  const sparseDir = await workspace(t);
  const sparseArchive = tarball(
    tarEntry({ name: "fix-git/1/ok.log", content: "fine\n" }),
    tarEntry({ name: "fix-git/1/sparse", type: "S" }),
  );
  assert.equal(
    (
      await trialArchiveSink(join(sparseDir, "trials"))(
        { harness: "opencode", task: "fix-git", attempt: 1 },
        sparseArchive,
      )
    ).archived,
    true,
  );
  assert.equal(
    await readFile(join(sparseDir, "trials/opencode/fix-git/1/ok.log"), "utf8"),
    "fine\n",
  );
  await assert.rejects(access(join(sparseDir, "trials/opencode/fix-git/1/sparse")), {
    code: "ENOENT",
  });
  // A special member with a hostile path still rejects the archive: paths are validated for every member.
  const dir = await workspace(t);
  const hostile = tarball(
    tarEntry({ name: "fix-git/1/ok.log", content: "fine\n" }),
    tarEntry({ name: "fix-git/1/../../escape", type: "2", linkname: "/etc/passwd" }),
  );
  assert.deepEqual(
    await trialArchiveSink(join(dir, "trials"))(
      { harness: "opencode", task: "fix-git", attempt: 1 },
      hostile,
    ),
    {
      archived: false,
      note: "trial archive rejected: unsafe archive member: fix-git/1/../../escape",
    },
  );
  await assert.rejects(access(join(dir, "trials")), { code: "ENOENT" });
});

test("traversal, absolute paths, foreign tasks, and oversized entry counts are rejected", async (t) => {
  const dir = await workspace(t);
  const sink = trialArchiveSink(join(dir, "trials"));
  for (const [path, reason] of [
    ["fix-git/1/../../escape", "unsafe archive member: fix-git/1/../../escape"],
    ["/fix-git/1/abs", "unsafe archive member: /fix-git/1/abs"],
    ["other-task/1/agent.log", "unsafe archive member: other-task/1/agent.log"],
  ]) {
    assert.deepEqual(
      await sink(
        { harness: "eve", task: "fix-git", attempt: 1 },
        tarball(tarEntry({ name: path, content: "x" })),
      ),
      { archived: false, note: `trial archive rejected: ${reason}` },
    );
  }
  const many = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, index) =>
    tarEntry({ name: `fix-git/1/f${index}` }),
  );
  assert.deepEqual(await sink({ harness: "eve", task: "fix-git", attempt: 1 }, tarball(...many)), {
    archived: false,
    note: `trial archive rejected: more than ${MAX_ARCHIVE_ENTRIES} entries`,
  });
  assert.deepEqual(await sink({ harness: "../x", task: "fix-git", attempt: 1 }, tarball()), {
    archived: false,
    note: "trial archive rejected: unsafe trial identity",
  });
  assert.deepEqual(await sink({ harness: "eve", task: "../fix-git", attempt: 1 }, tarball()), {
    archived: false,
    note: "trial archive rejected: unsafe trial identity",
  });
  await assert.rejects(access(join(dir, "trials")), { code: "ENOENT" });
});
