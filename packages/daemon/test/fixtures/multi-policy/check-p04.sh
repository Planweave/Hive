#!/bin/sh
set -eu
fixture=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
workspaces=$(CDPATH='' cd -- "$fixture/../../.." && pwd)
progress=${HIVE_P04_PROGRESS_DIR:-"$workspaces/hive-progress"}
desktop=${HIVE_P04_DESKTOP_DIR:-"$workspaces/hive-timeline/packages/desktop"}
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
"$progress/node_modules/.bin/tsc" --target es2022 --module nodenext --types node \
  --typeRoots "$progress/node_modules/@types" --strict --skipLibCheck --noEmitOnError \
  --rootDir "$progress/packages/core/src" --outDir "$build" "$progress/packages/core/src/progress/index.ts"
node "$fixture/p04-replay.mjs" "$build/progress/index.js" "$desktop"
