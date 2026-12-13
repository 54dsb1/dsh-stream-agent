#!/bin/sh
# streambash — POSIX launcher: real bash, no login shell, deterministic environment.
# Windows users: bin/streambash.exe (same PATH/environment setup, plus --timeout).
if [ -n "${STREAMBASH_BASH:-}" ]; then
  BASH_BIN=$STREAMBASH_BASH
elif [ -x /bin/bash ]; then
  BASH_BIN=/bin/bash
elif command -v bash >/dev/null 2>&1; then
  BASH_BIN=$(command -v bash)
else
  echo "streambash: bash not found (set STREAMBASH_BASH)" >&2
  exit 127
fi
NO_COLOR=1 TERM=dumb PAGER=cat GIT_PAGER=cat exec "$BASH_BIN" --noprofile --norc "$@"
