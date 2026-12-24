#!/bin/sh
set -eu
cd "$(dirname "$0")"
core=${1:-../../../../hive-progress/packages/core/src}
mkdir -p dist/round3
build=$(mktemp -d dist/round3/core.XXXXXX)
mkdir "$build/src"
cp -R "$core/progress" "$build/src/"
cp "$core/types.ts" "$build/src/"
(
 cd "$build"
 shasum -a 256 src/types.ts src/progress/*.ts > source.sha256
 pnpm exec tsc --target ES2023 --module NodeNext --strict --skipLibCheck --types node --outDir out src/progress/index.ts
 shasum -a 256 out/types.js out/progress/*.js > build.sha256
)
echo "$build"
