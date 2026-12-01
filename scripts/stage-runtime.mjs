/**
 * Stage the Worker runtime closure into a self-contained directory for Docker.
 *
 * Workspace packages are copied without their `node_modules` (which contain
 * pnpm symlinks relative to the host store). External packages are copied as
 * real directories so resolution from any copied package reaches `<dest>/node_modules`.
 *
 * Usage: node scripts/stage-runtime.mjs <dshRepoRoot> <destDir>
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeRuntimeClosure } from './runtime-closure.mjs'

const SCOPE = '@deepseek-ai/'
const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const workerRoot = path.resolve(scriptsDir, '..')

const [dshRepoRootArg, destDirArg] = process.argv.slice(2)
if (!dshRepoRootArg || !destDirArg) {
  throw new Error('usage: node scripts/stage-runtime.mjs <dshRepoRoot> <destDir>')
}
const dshRepoRoot = path.resolve(dshRepoRootArg)
const destDir = path.resolve(destDirArg)

const { workerSrc, workspace, externals } = computeRuntimeClosure(dshRepoRoot, workerRoot)

const copyDir = (from, to, { skipNodeModules = false, skipDirNames = [] } = {}) => {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skipNodeModules && entry.name === 'node_modules') continue
    if (skipDirNames.includes(entry.name)) continue
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), target)
    } else if (entry.isDirectory()) {
      copyDir(source, target, { skipNodeModules, skipDirNames })
    } else {
      fs.copyFileSync(source, target)
    }
  }
}

fs.rmSync(destDir, { recursive: true, force: true })
fs.mkdirSync(destDir, { recursive: true })

for (const [, from] of workspace) {
  copyDir(from, path.join(destDir, path.relative(dshRepoRoot, from)), { skipNodeModules: true })
}

const scopeDir = path.join(destDir, 'node_modules', '@deepseek-ai')
fs.mkdirSync(scopeDir, { recursive: true })
for (const [name, from] of workspace) {
  fs.symlinkSync(
    path.relative(scopeDir, path.join(destDir, path.relative(dshRepoRoot, from))),
    path.join(scopeDir, name.slice(SCOPE.length)),
  )
}

for (const [name, source] of externals) {
  copyDir(source, path.join(destDir, 'node_modules', name), { skipNodeModules: true })
}

fs.writeFileSync(
  path.join(destDir, 'runtime-closure.json'),
  `${JSON.stringify({ workspace: [...workspace.keys()].sort(), external: [...externals.keys()].sort() }, null, 2)}\n`,
)

copyDir(workerSrc, path.join(destDir, 'worker', 'src'), { skipNodeModules: true, skipDirNames: ['test'] })
fs.copyFileSync(path.join(workerRoot, 'package.json'), path.join(destDir, 'worker', 'package.json'))

console.log(
  `[stage-runtime] ${workspace.size} workspace packages, ${externals.size} external: ${[...externals.keys()].sort().join(', ')}`,
)
