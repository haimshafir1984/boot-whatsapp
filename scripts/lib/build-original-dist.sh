#!/bin/sh
# Builds the ORIGINAL (pre-outbox-index) code into a temp folder, as the oracle for scripts/test-outbox-index-differential.js and
# scripts/measure-outbox-scaling.js. Base commit = origin/master when the index was written (bbe339d), NOT the current HEAD.
# Usage: sh scripts/lib/build-original-dist.sh [base-commit]   (run from the repo root; needs node_modules there)
set -e
BASE="${1:-bbe339d}"
DEST="${TMPDIR:-${TEMP:-/tmp}}/fastpg-orig-src"
rm -rf "$DEST" && mkdir -p "$DEST"
git archive "$BASE" | tar -x -C "$DEST"
ROOT="$(pwd)"
if command -v powershell >/dev/null 2>&1; then
  powershell -NoProfile -Command "New-Item -ItemType Junction -Path '$(cygpath -w "$DEST")\\node_modules' -Target '$(cygpath -w "$ROOT")\\node_modules' | Out-Null"
else
  ln -s "$ROOT/node_modules" "$DEST/node_modules"
fi
( cd "$DEST" && node node_modules/typescript/bin/tsc -p . )
if [ -f "$DEST/dist/outboxIndex.js" ]; then echo "base commit $BASE already contains outboxIndex.js: not an original build" >&2; exit 1; fi
echo "original build at $DEST/dist (base $BASE)"
