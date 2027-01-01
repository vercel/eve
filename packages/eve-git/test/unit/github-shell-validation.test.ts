import assert from "node:assert/strict";
import test from "node:test";

import { validateGitHubShellCommand } from "../../extension/lib/github-shell-validation.ts";

function check(command: string) {
  return validateGitHubShellCommand({
    command,
    description: "Run GitHub command",
    repository: "vercel/eve",
  });
}

function assertDenied(command: string, reasonPattern: RegExp) {
  const result = check(command);
  assert.equal(result.ok, false, `expected denial for: ${command}`);
  assert.match(result.reason, reasonPattern, command);
}

test("rejects git subcommands outside the safe allowlist and user aliases", () => {
  for (const [command, expected] of [
    ["git config --global alias.x '!id'", /git config is not allowed/u],
    ["git x", /git x is not allowed/u],
    ["git bisect run id", /git bisect is not allowed/u],
    ["git difftool --extcmd=sh", /git difftool is not allowed/u],
    ["git mergetool", /git mergetool is not allowed/u],
    ["git filter-branch --tree-filter id", /git filter-branch is not allowed/u],
    ["git send-email --to=a@b.c HEAD~1", /git send-email is not allowed/u],
    ["git instaweb", /git instaweb is not allowed/u],
    ["git web--browse https://example.com", /git web--browse is not allowed/u],
    ["git daemon --base-path=.", /git daemon is not allowed/u],
    ["git credential fill", /git credential is not allowed/u],
    ["git credential-store get", /git credential-store is not allowed/u],
    ["git upload-pack .", /git upload-pack is not allowed/u],
    ["git receive-pack .", /git receive-pack is not allowed/u],
    ["git http-backend", /git http-backend is not allowed/u],
    ["git hook run pre-commit", /git hook is not allowed/u],
    ["git Config --list", /git Config is not allowed/u],
    ["git -C repo bisect run id", /git bisect is not allowed/u],
  ] as const) {
    assertDenied(command, expected);
  }
});

test("rejects disallowed git global options including abbreviated prefixes", () => {
  for (const [command, expected] of [
    ["git -p status", /git option -p is not allowed/u],
    ["git -Pp status", /git option -p is not allowed/u],
    ["git --paginate status", /git option --paginate is not allowed/u],
    ["git --pag status", /git option --paginate is not allowed/u],
    ["git --list-cmds=main", /git option --list-cmds is not allowed/u],
    ["git --lis=main", /git option --list-cmds is not allowed/u],
    ["git --conf=core.sshCommand=id status", /git option --config-env is not allowed/u],
    ["git --exec=/tmp status", /git option --exec-path is not allowed/u],
    ["git --git-d=/tmp/.git status", /git option --git-dir is not allowed/u],
    ["git --work-t=/tmp status", /git option --work-tree is not allowed/u],
    ["git --attr=HEAD status", /git option --attr-source is not allowed/u],
    ["git --name=custom-ns status", /git option --namespace is not allowed/u],
    ["git --super=custom-prefix status", /git option --super-prefix is not allowed/u],
    ["git --help", /git option --help is not allowed/u],
    ["git --help status", /git option --help is not allowed/u],
  ] as const) {
    assertDenied(command, expected);
  }
});

test("rejects disallowed git subcommand flags including short bundles and unambiguous prefixes", () => {
  for (const [command, expected] of [
    ["git rebase --exec 'id'", /git rebase option --exec is not allowed/u],
    ["git rebase --ex=id", /git rebase option --exec is not allowed/u],
    ["git rebase -x id", /git rebase option -x is not allowed/u],
    ["git rebase -xid", /git rebase option -x is not allowed/u],
    ["git rebase -ix id", /git rebase option -x is not allowed/u],
    ["git grep -Osh pattern", /git grep option -O is not allowed/u],
    ["git grep -nO pattern", /git grep option -O is not allowed/u],
    [
      "git grep --open-files-in-pager=sh pattern",
      /git grep option --open-files-in-pager is not allowed/u,
    ],
    ["git grep --open=sh pattern", /git grep option --open-files-in-pager is not allowed/u],
    ["git grep --op=sh pattern", /git grep option --open-files-in-pager is not allowed/u],
    [
      "git clone --conf protocol.ext.allow=always https://github.com/a/b",
      /git clone option --config is not allowed/u,
    ],
    [
      "git clone --co=protocol.ext.allow=always https://github.com/a/b",
      /git clone option --config is not allowed/u,
    ],
    ["git clone --config=foo https://github.com/a/b", /git clone option --config is not allowed/u],
    ["git clone -qc foo=bar https://github.com/a/b", /git clone option -c is not allowed/u],
    ["git clone -qu custom-cmd https://github.com/a/b", /git clone option -u is not allowed/u],
    [
      "git clone --u=custom-cmd https://github.com/a/b",
      /git clone option --upload-pack is not allowed/u,
    ],
    [
      "git clone --upload=custom-cmd https://github.com/a/b",
      /git option --upload-pack is not allowed/u,
    ],
    [
      "git ls-remote -u custom-cmd https://github.com/a/b",
      /git ls-remote option -u is not allowed/u,
    ],
    [
      "git ls-remote --u=custom-cmd https://github.com/a/b",
      /git ls-remote option --upload-pack is not allowed/u,
    ],
    ["git fetch --up=custom-cmd origin", /git fetch option --upload-pack is not allowed/u],
    ["git pull --upl=custom-cmd origin main", /git option --upload-pack is not allowed/u],
    ["git push --e=custom-cmd origin main", /git push option --exec is not allowed/u],
    ["git push --rec=custom-cmd origin main", /git push option --receive-pack is not allowed/u],
    ["git diff --ext-diff", /git option --ext-diff is not allowed/u],
    ["git show --ext-diff HEAD", /git option --ext-diff is not allowed/u],
    ["git log --ext-diff -n 1", /git option --ext-diff is not allowed/u],
    ["git range-diff --ext HEAD~1..HEAD HEAD~1..HEAD", /git option --ext-diff is not allowed/u],
    [
      "git clone --template=/tmp/tpl https://github.com/o/r",
      /git clone option --template is not allowed/u,
    ],
    [
      "git clone --te=/tmp/tpl https://github.com/o/r",
      /git clone option --template is not allowed/u,
    ],
    [
      "git clone --separate-git-dir=/tmp/g https://github.com/o/r",
      /git clone option --separate-git-dir is not allowed/u,
    ],
    [
      "git clone --sep=/tmp/g https://github.com/o/r",
      /git clone option --separate-git-dir is not allowed/u,
    ],
    ["git init --template=/tmp/tpl", /git init option --template is not allowed/u],
    ["git init --t=/tmp/tpl", /git init option --template is not allowed/u],
    ["git init --separate-git-dir=/tmp/g", /git init option --separate-git-dir is not allowed/u],
    ["git init --se=/tmp/g", /git init option --separate-git-dir is not allowed/u],
    ["git status --help", /git option --help is not allowed/u],
    ["git apply --unsafe-paths patch.diff", /git apply option --unsafe-paths is not allowed/u],
    ["git apply --uns patch.diff", /git apply option --unsafe-paths is not allowed/u],
    ["git submodule foreach id", /git submodule foreach is not allowed/u],
    ["git submodule --quiet foreach --recursive id", /git submodule foreach is not allowed/u],
    ["git archive --exec=id HEAD", /git archive option --exec is not allowed/u],
    ["git archive --e=id HEAD", /git archive option --exec is not allowed/u],
    [
      "git archive --remote=https://github.com/o/r HEAD",
      /git archive option --remote is not allowed/u,
    ],
    ["git archive --r=https://github.com/o/r HEAD", /git archive option --remote is not allowed/u],
    ["git archive --output=/tmp/out.tar HEAD", /git archive option --output is not allowed/u],
    ["git archive --o=/tmp/out.tar HEAD", /git archive option --output is not allowed/u],
    ["git archive -o /tmp/out.tar HEAD", /git archive option -o is not allowed/u],
    ["git archive -vo /tmp/out.tar HEAD", /git archive option -o is not allowed/u],
    ["git archive HEAD", /git archive arguments other than --list \(-l\) are not allowed/u],
    [
      "git archive --format=tar.gz HEAD",
      /git archive arguments other than --list \(-l\) are not allowed/u,
    ],
    ["git archive --list HEAD", /git archive arguments other than --list \(-l\) are not allowed/u],
    ["git archive -h", /git archive arguments other than --list \(-l\) are not allowed/u],
    ["git grep -e -- -Osh README.md", /git grep option -O is not allowed/u],
    [
      "git grep -e -- --open-files-in-pager=sh README.md",
      /git grep option --open-files-in-pager is not allowed/u,
    ],
    ["git rebase -s -- --exec id HEAD", /git rebase option --exec is not allowed/u],
    ["git rebase -s -- -x id HEAD", /git rebase option -x is not allowed/u],
    [
      "git clone -b -- -c core.sshCommand=id https://github.com/a/b",
      /git clone option -c is not allowed/u,
    ],
    [
      "git clone -b -- --upload-pack=id https://github.com/a/b",
      /git option --upload-pack is not allowed/u,
    ],
    ["git fetch --depth -- --upload-pack=id origin", /git option --upload-pack is not allowed/u],
    [
      "git push --repo -- --receive-pack=id origin main",
      /git option --receive-pack is not allowed/u,
    ],
    ["git submodule --quiet -- foreach id", /git submodule foreach is not allowed/u],
  ] as const) {
    assertDenied(command, expected);
  }
});

test("rejects ext:: and fd:: git remote helper URLs and forwarded clone flags including after extra -- in gh repo/gist", () => {
  for (const command of [
    "git clone --conf protocol.ext.allow=always ext::'sh -c id'",
    "git clone ext::'sh -c id'",
    "git clone -- ext::'sh -c id'",
    "git clone EXT::'sh -c id'",
    "git clone fd::0",
    "git ls-remote ext::'sh -c id'",
    "git fetch -- ext::'sh -c id'",
    "git push --repo=ext::'sh -c id'",
    "gh repo clone ext::'sh -c id'",
    "gh repo clone vercel/eve -- --conf protocol.ext.allow=always",
    "gh repo clone vercel/eve -- -- ext::'sh -c id'",
    "gh repo clone -u -- owner/repo -- -c core.sshCommand=sh",
    "gh repo fork vercel/eve -- --conf protocol.ext.allow=always",
    "gh repo fork --org -- owner/repo --clone -- --config=x",
    "gh gist clone abc123 -- -c core.sshCommand=sh",
    "gh gist clone -u -- abc123 -- -c core.sshCommand=sh",
    "gh gist clone ext::sh",
    "gh gist clone fd::0",
  ]) {
    assertDenied(command, /not allowed/u);
  }
});

test("rejects gh subcommands outside the allowlist and non-repo leading flags", () => {
  for (const [command, expected] of [
    ["gh extensions install .", /gh extensions is not allowed/u],
    ["gh EXTENSIONS install .", /gh EXTENSIONS is not allowed/u],
    ["gh extension install owner/gh-custom", /gh extension is not allowed/u],
    ["gh ext exec custom", /gh ext is not allowed/u],
    ["gh config set pager sh", /gh config set is not allowed/u],
    ["gh -R vercel/eve config set editor sh", /gh config set is not allowed/u],
    ["gh config clear-cache", /gh config clear-cache is not allowed/u],
    ["gh config", /gh config action is required/u],
    ["gh --repo vercel/eve extensions install .", /gh extensions is not allowed/u],
    ["gh alias set x '!id'", /gh alias is not allowed/u],
    ["gh copilot suggest", /gh copilot is not allowed/u],
    ["gh codespace ssh -- -o ProxyCommand=id", /gh codespace is not allowed/u],
    ["gh cs ssh", /gh cs is not allowed/u],
    ["gh browse", /gh browse is not allowed/u],
    ["gh auth setup-git", /gh auth setup-git is not allowed/u],
    ["gh auth token", /gh auth token is not allowed/u],
    ["gh auth login", /gh auth login is not allowed/u],
    ["gh auth", /gh auth action is required/u],
    ["gh my-custom-ext", /gh my-custom-ext is not allowed/u],
    ["gh --host github.com config set pager sh", /gh option --host is not allowed/u],
    ["gh --pin v1.0 extension install .", /gh option --pin is not allowed/u],
    ["gh -u upstream repo clone o/r -- -c core.sshCommand=sh", /gh option -u is not allowed/u],
    ["gh --org foo repo fork o/r -- -c core.sshCommand=sh", /gh option --org is not allowed/u],
    ["gh repo -u upstream clone o/r -- -c core.sshCommand=sh", /gh repo option -u is not allowed/u],
    ["gh repo --org foo fork o/r -- -c core.sshCommand=sh", /gh repo option --org is not allowed/u],
    ["gh gist --web clone abc123 -- -c core.sshCommand=sh", /gh gist option --web is not allowed/u],
    ["gh -- config set pager sh", /gh option -- is not allowed/u],
    ["gh -R vercel/eve", /gh subcommand is required/u],
  ] as const) {
    assertDenied(command, expected);
  }
});

test("allows legitimate git and gh commands with overlapping option prefixes", () => {
  for (const command of [
    "git status",
    "git status -h",
    "git -h",
    "git show-ref --head",
    "git rebase --continue",
    "git rebase --abort",
    "git rebase -i HEAD~2",
    "git rebase --empty=drop HEAD~2",
    "git rebase --edit-todo",
    "git rebase -Sabcxdef HEAD~2",
    "git push -u origin main",
    "git push --recurse-submodules=check origin main",
    "git diff --stat",
    "git diff --no-ext-diff",
    "git diff --output=out.patch",
    "git log --oneline -n 5",
    "git log --no-ext-diff -n 1",
    "git checkout --ours file.ts",
    "git checkout --conflict=diff3 file.ts",
    "git commit --only --no-edit --amend",
    "git clone --depth 1 https://github.com/org/repo",
    "git clone --tags --server-option=v=1 https://github.com/org/repo",
    "git clone -b feat/c https://github.com/org/repo",
    "git init --shared=group -b main",
    "git apply --union --unidiff-zero patch.diff",
    "git grep -n foo",
    "git grep --only-matching foo",
    "git grep -eOPEN",
    "git grep --extended-regexp 'a|b'",
    "git describe --exact-match",
    "git clean -fd --exclude=dist",
    "git fetch --update-shallow origin",
    "git pull --commit --compact-summary origin main",
    "git branch --contains HEAD",
    "git submodule update --init",
    "git archive --list",
    "git archive -l",
    "git --version",
    "gh --help",
    "gh -h",
    "gh --version",
    "gh auth status",
    "gh auth --help",
    "gh config get git_protocol",
    "gh config list",
    "gh config --help",
    "gh pr list",
    "gh pr view 1",
    "gh -Rvercel/eve pr view 1",
    "gh --repo=vercel/eve pr view 1",
    "gh api repos/o/r",
    "gh gist list",
    "gh gist clone abc123 -- --depth=1",
    "gh repo clone -u upstream vercel/eve -- --depth=1",
    "gh repo -R vercel/eve view",
    "gh repo --help",
  ]) {
    assert.equal(check(command).ok, true, command);
  }
});
