# Portable bundle example

Compiles the agent in `agent/` into a portable bundle with `compilePortableBundle` from `eve/bundle`, copies the result into a directory the app has never been in, and checks that the bundle carries its format version and no host path.

```bash
pnpm --filter portable-bundle-example bundle
```

Read [Portable bundles](../../docs/guides/portable-bundles.md) for what a bundle contains, how a runner loads it, and what the format version guarantees.

To copy this directory out of the repo, replace `"eve": "workspace:*"` in `package.json` with a published version.
