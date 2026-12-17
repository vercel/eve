#!/bin/sh
set -eu

find_real_git() {
  if [ -n "${EVE_GIT_REAL:-}" ]; then
    printf '%s\n' "$EVE_GIT_REAL"
    return
  fi
  if [ -x /usr/bin/git ]; then
    printf '%s\n' /usr/bin/git
    return
  fi
  self_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  old_ifs=$IFS
  IFS=:
  for dir in $PATH; do
    [ -n "$dir" ] || dir=.
    norm_dir=${dir%/}
    [ -n "$norm_dir" ] || norm_dir=/
    if [ "$norm_dir" != "$self_dir" ] && [ -x "$norm_dir/git" ]; then
      IFS=$old_ifs
      printf '%s\n' "$norm_dir/git"
      return
    fi
  done
  IFS=$old_ifs
  printf '%s\n' /usr/bin/git
}

subcommand=""
prev_opt=""
has_push_opt=0
for arg in "$@"; do
  if [ -n "$prev_opt" ]; then
    if [ "$prev_opt" = "-c" ]; then
      case "$arg" in
        [Pp][Uu][Ss][Hh].[Pp][Uu][Ss][Hh][Oo][Pp][Tt][Ii][Oo][Nn]=*) has_push_opt=1 ;;
      esac
    fi
    prev_opt=""
    continue
  fi
  case "$arg" in
    -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--attr-source)
      prev_opt=$arg
      ;;
    -c[Pp][Uu][Ss][Hh].[Pp][Uu][Ss][Hh][Oo][Pp][Tt][Ii][Oo][Nn]=*)
      has_push_opt=1
      ;;
    --)
      break
      ;;
    -*)
      ;;
    *)
      subcommand=$arg
      break
      ;;
  esac
done

if [ "$subcommand" = "push" ] && [ "${EVE_GIT_SIGNED_PUSH:-}" = "1" ] && [ -n "${GH_TOKEN:-}" ]; then
  if [ "$has_push_opt" = 1 ]; then
    printf '%s\n' "gh-signed-push: signed push does not support push options" >&2
    exit 1
  fi
  self_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  exec "$self_dir/../gh-signed-push" "$@"
fi

exec "$(find_real_git)" "$@"
