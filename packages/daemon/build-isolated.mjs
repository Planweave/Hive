import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '../..')
process.chdir(root)

const BASELINE = '7f1fd4999bab17259de45c5b60c475d13bf67a8e'
const PROTECTED_R4 = 'dist/connect-r4-5ab1ca06bc23'

const hashBytes = (buf) => createHash('sha256').update(buf).digest('hex')
const hashFile = (file) => hashBytes(readFileSync(file))

function walkFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else if (entry.isFile()) out.push(relative(base, full))
  }
  return out
}

function sha256Manifest(dir, files) {
  return (
    files
      .slice()
      .sort()
      .map((f) => `${hashFile(join(dir, f))}  ${f}`)
      .join('\n') + '\n'
  )
}

function fingerprintProtectedR4() {
  if (!existsSync(PROTECTED_R4)) return null
  return hashBytes(
    Buffer.from(
      [
        hashFile(join(PROTECTED_R4, 'runtime.sha256')),
        hashFile(join(PROTECTED_R4, 'host.sha256')),
        hashFile(join(PROTECTED_R4, 'packages/daemon/sources.json')),
      ].join('\n'),
    ),
  )
}

const args = process.argv.slice(2)
const fromWorkspaces = args.includes('--from-workspaces')
const manifestArgIdx = args.indexOf('--manifest')
const manifestPath =
  manifestArgIdx >= 0 && args[manifestArgIdx + 1]
    ? resolve(args[manifestArgIdx + 1])
    : join(root, 'packages/daemon/sources.json')

const r4Before = fingerprintProtectedR4()
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
assert.equal(manifest.baseline, BASELINE, '基线提交号不匹配')
assert(Array.isArray(manifest.sources) && manifest.sources.length > 0, '源码清单为空')

// Verify and load real source files strictly (never reading prebuilt dist/latest).
const resolvedSources = manifest.sources.map((entry) => {
  assert(!entry.path.includes('/dist/') && !entry.path.startsWith('dist/'), '禁止引用旧 dist 产物')
  const baseDir = fromWorkspaces
    ? resolve(root, '..', entry.workspace)
    : join(root, '.connect-src')
  if (fromWorkspaces) {
    assert.equal(
      execFileSync('git', ['-C', baseDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      BASELINE,
      `${entry.workspace} 基线不一致`,
    )
  }
  const file = join(baseDir, entry.path)
  assert.equal(realpathSync(file), file, '拒绝符号链接源码: ' + file)
  assert(lstatSync(file).isFile(), '源码缺失: ' + file)
  const bytes = readFileSync(file)
  const actualSha = hashBytes(bytes)
  if (!fromWorkspaces) {
    assert.equal(actualSha, entry.sha256, `源码摘要不匹配: ${entry.path}`)
  }
  return { ...entry, sha256: actualSha, bytes }
})

const effectiveManifest = {
  baseline: BASELINE,
  sources: resolvedSources.map(({ bytes: _b, ...rest }) => rest),
}
const manifestJson = JSON.stringify(effectiveManifest, null, 2) + '\n'
const daemonFiles = walkFiles(join(root, 'packages/daemon/src')).concat(
  walkFiles(join(root, 'packages/daemon/web')).map((f) => 'web/' + f),
)
const combinedSeed = hashBytes(
  Buffer.from(
    manifestJson +
      daemonFiles
        .map((f) =>
          f.startsWith('web/')
            ? hashFile(join(root, 'packages/daemon', f))
            : hashFile(join(root, 'packages/daemon/src', f)),
        )
        .join('\n'),
  ),
)

const releaseName = 'connect-v1-' + combinedSeed.slice(0, 12)
const releaseDir = join(root, 'dist', releaseName)
assert.notEqual(resolve(releaseDir), resolve(PROTECTED_R4), '绝不允许覆盖 R4 封存目录')

rmSync(releaseDir, { recursive: true, force: true })
mkdirSync(releaseDir, { recursive: true })

// 1. Copy verified sources into isolated release .connect-src and stage/src
const relConnectSrc = join(releaseDir, '.connect-src')
const stageSrc = join(releaseDir, 'stage-src')
const outApp = join(releaseDir, 'app')
const verifyOut = join(releaseDir, 'recompile-verify')

for (const entry of resolvedSources) {
  const dest = join(relConnectSrc, entry.path)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, entry.bytes)
}

for (const sub of ['core/src/progress', 'adapters/planner']) {
  cpSync(join(relConnectSrc, 'packages', sub), join(stageSrc, sub), { recursive: true })
}
cpSync(join(root, 'packages/core/src/types.ts'), join(stageSrc, 'core/src/types.ts'))
cpSync(join(root, 'packages/daemon/src'), join(stageSrc, 'daemon'), { recursive: true })

// Write isolated tsconfig and compile from real sources ONLY
const isoTsconfig = join(releaseDir, 'tsconfig.build.json')
writeFileSync(
  isoTsconfig,
  JSON.stringify(
    {
      extends: '../../tsconfig.base.json',
      compilerOptions: {
        rootDir: './stage-src',
        outDir: './app',
        rewriteRelativeImportExtensions: true,
        noEmitOnError: true,
      },
      include: ['./stage-src/daemon/*.ts'],
    },
    null,
    2,
  ) + '\n',
)

execFileSync('pnpm', ['exec', 'tsc', '-p', isoTsconfig], { stdio: 'inherit' })
// Second clean recompile to verify deterministic byte-identical JS output
execFileSync('pnpm', ['exec', 'tsc', '-p', isoTsconfig, '--outDir', verifyOut], {
  stdio: 'inherit',
})

const compiledA = walkFiles(outApp).filter((f) => f.endsWith('.js'))
const compiledB = walkFiles(verifyOut).filter((f) => f.endsWith('.js'))
assert.deepEqual(compiledA, compiledB, '复编输出文件清单不一致')
for (const jsFile of compiledA) {
  assert.equal(
    hashFile(join(outApp, jsFile)),
    hashFile(join(verifyOut, jsFile)),
    '复编 JS 字节不一致: ' + jsFile,
  )
}
rmSync(verifyOut, { recursive: true, force: true })
rmSync(stageSrc, { recursive: true, force: true })
rmSync(isoTsconfig, { force: true })

// 2. Copy non-TS runtime assets (SKILL.md, hermes.py, desktop web, daemon web)
for (const name of ['SKILL.md', 'hermes.py']) {
  cpSync(
    join(relConnectSrc, 'packages/adapters/planner', name),
    join(outApp, 'adapters/planner', name),
  )
}
mkdirSync(join(outApp, 'web'), { recursive: true })
cpSync(join(relConnectSrc, 'packages/desktop'), join(outApp, 'web'), { recursive: true })
cpSync(join(root, 'packages/daemon/web'), join(outApp, 'web'), { recursive: true })

// 3. Copy host package metadata, daemon sources/tests/docs/fixtures, and create dist/connect/app symlink
cpSync(join(root, 'package.json'), join(releaseDir, 'package.json'))
cpSync(join(root, 'tsconfig.base.json'), join(releaseDir, 'tsconfig.base.json'))
cpSync(join(root, 'packages/core'), join(releaseDir, 'packages/core'), { recursive: true })
cpSync(join(root, 'packages/daemon'), join(releaseDir, 'packages/daemon'), { recursive: true })
writeFileSync(join(releaseDir, 'packages/daemon/sources.json'), manifestJson)

mkdirSync(join(releaseDir, 'dist/connect'), { recursive: true })
symlinkSync('../../app', join(releaseDir, 'dist/connect/app'))

// 4. Generate deterministic manifests
const runtimeFiles = walkFiles(outApp).map((f) => 'app/' + f)
const hostFiles = walkFiles(join(releaseDir, 'packages/daemon')).map((f) => 'packages/daemon/' + f)
const runtimeManifest = sha256Manifest(releaseDir, runtimeFiles)
const hostManifest = sha256Manifest(releaseDir, hostFiles)
writeFileSync(join(releaseDir, 'runtime.sha256'), runtimeManifest)
writeFileSync(join(releaseDir, 'host.sha256'), hostManifest)

const groupDigest = (ws) =>
  hashBytes(
    Buffer.from(
      effectiveManifest.sources
        .filter((s) => s.workspace === ws)
        .map((s) => `${s.sha256}  ${s.path}`)
        .join('\n') + '\n',
    ),
  )

const summary = {
  release: releaseName,
  path: `dist/${releaseName}`,
  baseline: BASELINE,
  sourceMode: fromWorkspaces ? 'workspaces' : 'snapshot',
  builtAt: new Date().toISOString(),
  compiledJsFiles: compiledA.length,
  runtimeFileCount: runtimeFiles.length,
  hostFileCount: hostFiles.length,
  webEntry: {
    upstreamDesktopIndexHtml: effectiveManifest.sources.find((s) => s.path === 'packages/desktop/index.html')?.sha256 ?? null,
    servedWebIndexHtml: hashFile(join(outApp, 'web/index.html')),
    servedDesktopJs: hashFile(join(outApp, 'web/desktop.js')),
    servedClientJs: hashFile(join(outApp, 'web/client.js')),
  },
  digests: {
    sourcesJson: hashBytes(Buffer.from(manifestJson)),
    core: groupDigest('hive-progress'),
    planner: groupDigest('hive-planner'),
    desktop: groupDigest('hive-timeline'),
    evidence: groupDigest('hive-evidence'),
    runtimeSha256: hashBytes(Buffer.from(runtimeManifest)),
    hostSha256: hashBytes(Buffer.from(hostManifest)),
  },
  protectedR4Unchanged: r4Before === fingerprintProtectedR4(),
}
assert.equal(summary.protectedR4Unchanged, true, 'R4 封存目录指纹发生变化！')
writeFileSync(join(releaseDir, 'MANIFEST.json'), JSON.stringify(summary, null, 2) + '\n')
console.log(JSON.stringify(summary, null, 2))
