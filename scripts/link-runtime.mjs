/**
 * Link the Worker's runtime closure into `<workerRoot>/node_modules` for host
 * tests, so `node --test` resolves `@deepseek-ai/*` the same way the Docker
 * image does. Idempotent.
 *
 * Resolution order for upstream `deepseek-harness` root:
 *   1. CLI arg (`node scripts/link-runtime.mjs /path/to/deepseek-harness`)
 *   2. `DSH_REPO_ROOT` environment variable
 *   3. `<workerRoot>/vendor/deepseek-harness` (pinned git submodule)
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeRuntimeClosure } from './runtime-closure.mjs'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const workerRoot = path.resolve(scriptsDir, '..')
const defaultDshRoot = path.join(workerRoot, 'vendor', 'deepseek-harness')
const modulesDir = path.join(workerRoot, 'node_modules')

function resolveDshRoot(explicitRoot) {
  if (explicitRoot) return path.resolve(explicitRoot)
  if (process.env.DSH_REPO_ROOT) return path.resolve(process.env.DSH_REPO_ROOT)
  return defaultDshRoot
}

function link(name, target) {
  const linkPath = path.join(modulesDir, name)
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.rmSync(linkPath, { force: true, recursive: true })
      fs.symlinkSync(target, linkPath, 'dir')
      return
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt === 9) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
}

export function ensureRuntimeLinks(explicitRoot) {
  const dshRoot = resolveDshRoot(explicitRoot)
  if (!fs.existsSync(path.join(dshRoot, 'packages'))) {
    throw new Error(
      `Upstream deepseek-harness checkout not found at "${dshRoot}". ` +
      'Run `git submodule update --init --recursive` or set DSH_REPO_ROOT=/path/to/deepseek-harness.',
    )
  }
  const { workspace, externals } = computeRuntimeClosure(dshRoot, workerRoot)
  for (const [name, dir] of workspace) link(name, dir)
  for (const [name, dir] of externals) link(name, dir)
  return { dshRoot, workspace: workspace.size, externals: externals.size }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const counts = ensureRuntimeLinks(process.argv[2])
  console.log(
    `[link-runtime] linked ${counts.workspace} workspace and ${counts.externals} external packages from ${counts.dshRoot} into ${modulesDir}`,
  )
}
