/**
 * Derive the Worker's runtime closure from its own imports.
 *
 * Both the image stager (`stage-runtime.mjs`) and the host-test linker
 * (`link-runtime.mjs`) call this, so a hand-maintained package list can never
 * drift when upstream DeepSeek Harness adds a transitive dependency.
 *
 * @module dsh-cloud-worker/runtime-closure
 */

import fs from 'node:fs'
import path from 'node:path'

const SCOPE = '@deepseek-ai/'

/**
 * Collect the `@deepseek-ai/*` specifiers the Worker imports, including
 * double-quoted and dynamic `import()` forms. Test sources are skipped.
 *
 * @param {string} workerSrc - the Worker's `src` directory
 * @returns {Set<string>} package names, not specifiers with subpaths
 */
function workerEntryPoints(workerSrc) {
  const names = new Set()
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'test') continue
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.mjs')) continue
      const source = fs.readFileSync(full, 'utf8')
      for (const match of source.matchAll(
        /from\s+['"](@deepseek-ai\/[^'"]+)['"]|import\(\s*['"](@deepseek-ai\/[^'"]+)['"]\s*\)/g,
      )) {
        const specifier = match[1] ?? match[2]
        const parts = specifier.split('/')
        names.add(`${parts[0]}/${parts[1]}`)
      }
    }
  }
  walk(workerSrc)
  return names
}

/**
 * Index every workspace package inside the upstream `deepseek-harness` checkout.
 *
 * @param {string} dshRepoRoot - root of the `deepseek-harness` repository holding `vendor/` and `packages/`
 * @returns {Map<string, string>} manifest name to directory
 */
function workspacePackages(dshRepoRoot) {
  const byName = new Map()
  const add = (dir) => {
    const manifest = path.join(dir, 'package.json')
    if (!fs.existsSync(manifest)) return
    const { name } = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    if (typeof name === 'string' && name.startsWith(SCOPE)) byName.set(name, dir)
  }
  const vendorDir = path.join(dshRepoRoot, 'vendor')
  if (fs.existsSync(vendorDir)) {
    for (const group of fs.readdirSync(vendorDir, { withFileTypes: true })) {
      if (group.isDirectory()) add(path.join(vendorDir, group.name))
    }
  }
  const packagesDir = path.join(dshRepoRoot, 'packages')
  if (fs.existsSync(packagesDir)) {
    for (const group of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!group.isDirectory()) continue
      const groupDir = path.join(packagesDir, group.name)
      for (const pkg of fs.readdirSync(groupDir, { withFileTypes: true })) {
        if (pkg.isDirectory()) add(path.join(groupDir, pkg.name))
      }
    }
  }
  return byName
}

/**
 * Resolve one external package to a real directory inside the upstream pnpm store.
 */
function resolveExternalSource(name, declaredBy, dshRepoRoot, byName) {
  const candidates = []
  if (declaredBy) candidates.push(path.join(declaredBy, 'node_modules', name))
  candidates.push(path.join(dshRepoRoot, 'node_modules', name))
  for (const dir of byName.values()) candidates.push(path.join(dir, 'node_modules', name))

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate)
  }
  throw new Error(`cannot resolve external package "${name}" inside ${dshRepoRoot}`)
}

/**
 * Compute the Worker's runtime closure.
 *
 * @param {string} dshRepoRoot - root of `deepseek-harness` (e.g. `./vendor/deepseek-harness`)
 * @param {string} workerRoot - root of `dsh-cloud-worker`
 * @returns {{ workerSrc: string, workerRoot: string, workspace: Map<string, string>, externals: Map<string, string> }}
 */
export function computeRuntimeClosure(dshRepoRoot, workerRoot) {
  const workerSrc = path.join(workerRoot, 'src')
  const byName = workspacePackages(dshRepoRoot)
  const workspace = new Map()
  const declaredExternals = new Set()
  const queue = [...workerEntryPoints(workerSrc)]
  const missing = []

  while (queue.length > 0) {
    const name = queue.pop()
    if (workspace.has(name)) continue
    const dir = byName.get(name)
    if (dir === undefined) {
      missing.push(name)
      continue
    }
    workspace.set(name, dir)

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    for (const section of ['dependencies', 'peerDependencies']) {
      for (const [dependency, spec] of Object.entries(manifest[section] ?? {})) {
        if (manifest.peerDependenciesMeta?.[dependency]?.optional) continue
        if (dependency.startsWith(SCOPE)) {
          queue.push(dependency)
        } else if (spec !== 'workspace:*') {
          declaredExternals.add(dependency)
        }
      }
    }
  }

  if (missing.length > 0) {
    throw new Error(`workspace packages not found in ${dshRepoRoot}: ${missing.join(', ')}`)
  }

  const externals = new Map()
  const stageExternal = (name, declaredBy) => {
    if (externals.has(name)) return
    const source = resolveExternalSource(name, declaredBy, dshRepoRoot, byName)
    externals.set(name, source)
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
    for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
      stageExternal(dependency, source)
    }
  }

  for (const name of [...declaredExternals].sort()) {
    const declaredBy = [...workspace.values()].find((dir) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      return name in (manifest.dependencies ?? {}) || name in (manifest.peerDependencies ?? {})
    })
    if (declaredBy === undefined) throw new Error(`no workspace package declares ${name}`)
    stageExternal(name, declaredBy)
  }

  return { workerSrc, workerRoot, workspace, externals }
}
