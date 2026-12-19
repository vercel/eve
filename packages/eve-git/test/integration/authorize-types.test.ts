import test from "node:test";

import git from "../../extension/extension.ts";

const broker = async () => {};

test("authorize receives owner only for app tokens", () => {
  git({
    github: {
      connector: "c",
      broker,
      principalType: "app",
      authorize: ({ owner }) => owner.toLowerCase() === "acme",
    },
  });
  git({
    github: {
      connector: "c",
      broker,
      principalType: "user",
      authorize: ({ repository, auth }) => {
        const unscoped: null = repository;
        return unscoped === null && auth !== null;
      },
    },
  });
  git({
    github: {
      connector: "c",
      broker,
      principalType: "user",
      // @ts-expect-error User tokens are not scoped to an owner.
      authorize: ({ owner }) => owner === "acme",
    },
  });
  git({
    github: {
      getToken: async ({ owner, name }) => `${owner}/${name ?? "*"}`,
      delivery: "command",
      host: "github.acme.internal",
      principalType: "app",
      authorize: ({ owner, repository }) => owner === "acme" && repository !== null,
    },
  });
  git({
    github: {
      authorization: { principalType: "user", getToken: async () => ({ token: "t" }) },
      delivery: "command",
      principalType: "user",
      authorize: ({ repository }) => repository === null,
    },
  });
});
