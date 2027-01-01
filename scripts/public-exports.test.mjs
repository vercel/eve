import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createFileSystemLayer } from "typescript/fs";
import { API, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/sync";
import { findInternalExports } from "./public-exports.mjs";

const api = new API();
after(() => api.close());

function check(files, entry = "/virtual/index.ts") {
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemLayer(Object.entries(files)),
    createPrograms: [
      {
        rootFiles: Object.keys(files),
        compilerOptions: {
          module: ModuleKind.ESNext,
          moduleResolution: ModuleResolutionKind.Bundler,
          target: ScriptTarget.ES2022,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
      },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  const issues = findInternalExports(
    program.getProject().checker,
    program,
    new Map([["eve/test", entry]]),
    new Set(Object.keys(files)),
  );
  return issues.map(({ file, message }) => `${file.replace(/^.*\/virtual\//, "")}: ${message}`);
}

test("reports a stripped declaration an entry re-exports through export *", () => {
  const issues = check({
    "/virtual/hidden.ts": `
      /** @internal Shared with tests only. */
      export const hiddenValue = 1;
      export const openValue = 2;
    `,
    "/virtual/index.ts": `export * from "./hidden.js";`,
  });
  assert.equal(issues.length, 1, issues.join("\n"));
  assert.match(
    issues[0],
    /^hidden\.ts: hiddenValue is exported from eve\/test but tagged @internal/,
  );
});

test("reports a stripped declaration an entry re-exports by name", () => {
  const issues = check({
    "/virtual/hidden.ts": `
      /** @internal */
      export interface Hidden { readonly value: string }
    `,
    "/virtual/index.ts": `export { type Hidden } from "./hidden.js";`,
  });
  assert.equal(issues.length, 1, issues.join("\n"));
  assert.match(issues[0], /^hidden\.ts: Hidden is exported from eve\/test/);
});

test("ignores exports that keep at least one declaration", () => {
  const issues = check({
    "/virtual/hidden.ts": `
      /** @internal */
      export function hiddenHelper(input: string): string { return input; }
    `,
    "/virtual/index.ts": `
      import { hiddenHelper } from "./hidden.js";
      export interface Shape {
        /** @internal */
        readonly hidden?: string;
        readonly open: string;
      }
      export function overloaded(input: string): string;
      /** @internal */
      export function overloaded(input: number): string;
      export function overloaded(input: string | number): string {
        return hiddenHelper(String(input));
      }
    `,
  });
  assert.deepEqual(issues, []);
});

test("reports an export whose every overload is stripped", () => {
  const issues = check({
    "/virtual/index.ts": `
      /** @internal */
      export function hidden(input: string): string;
      /** @internal */
      export function hidden(input: number): string;
      export function hidden(input: string | number): string { return String(input); }
    `,
  });
  assert.equal(issues.length, 1, issues.join("\n"));
  assert.match(issues[0], /hidden is exported from eve\/test/);
});
