#!/bin/sh
# Run cross-version browser tests against a disposable copy of the built site.
set -eu
test -f dist/index.html
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar --exclude=.git --exclude=.tmp -cf - . | tar -xf - -C "$work"
(
  cd "$work"
  cp -rn src/. dist/
  cp test/fixtures/retired/workspace.html.txt dist/classic.html
  for suite in "$@"; do
    case "$suite" in
      next) node scripts/next-smoke.mjs ;;
      *) npm run "test:$suite" ;;
    esac
  done
)
