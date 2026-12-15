#!/usr/bin/env node
// Checks the deployment diagnostic itself: each cause the script distinguishes
// is produced by a profile and a host that differ in exactly one way, so a
// wrong verdict shows up as a wrong sentence rather than as a missing branch.
//
// Usage: node test/why-missing.mjs

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const here = dirname(dirname(fileURLToPath(import.meta.url)))
const script = join(here, 'scripts', 'why-missing.mjs')
const name = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).name

// Scratch profiles live beside the checkout and are removed at the end, so a
// half-finished run leaves nothing behind outside the workspace.
const scratch = join(here, '..', '.tmp-ctx')
mkdirSync(scratch, { recursive: true })
const root = mkdtempSync(join(scratch, 'why-missing-'))
let checks = 0

/** Builds a profile directory that declares and resolves the plugin, or not. */
const profileOf = (label, { declare = true, link = true } = {}) => {
  const dir = join(root, label)
  mkdirSync(join(dir, 'node_modules', dirname(name)), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `probe-${label}`,
    private: true,
    dependencies: declare ? { [name]: `link:${here}` } : {},
    dsh: { profile: { bundles: declare ? [name] : [] } },
  }, null, 2))
  if (link) symlinkSync(here, join(dir, 'node_modules', name), 'dir')
  return dir
}

/** Runs the diagnostic and returns its stdout and exit code. */
const diagnose = async (base, profile) => {
  try {
    const { stdout } = await run(process.execPath, [script, '--base', base, '--profile', profile], { encoding: 'utf8' })
    return { code: 0, stdout }
  } catch (error) {
    return { code: error.code ?? 1, stdout: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

/** Serves one fixed status on the status route and nothing else. */
const hostServing = async (status) => {
  const server = createServer((request, response) => {
    const answer = request.url?.startsWith('/drift-guard/status') === true ? status : 404
    response.writeHead(answer, { 'content-type': 'text/plain' })
    response.end('probe')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

const good = profileOf('good')
const absent = profileOf('absent', { declare: false })
const unlinked = profileOf('unlinked', { link: false })

try {
  const missing = await hostServing(404)
  const absentHost = await diagnose(missing.base, good)
  assert.equal(absentHost.code, 1, 'a 404 from a host that has the plugin installed is still a failure')
  assert.match(absentHost.stdout, /why missing: installed but not loaded/u)
  assert.match(absentHost.stdout, /restart it/u)
  checks += 1

  const fenced = await hostServing(401)
  const fencedHost = await diagnose(fenced.base, good)
  assert.equal(fencedHost.code, 0, '401 means the route is registered behind the fence, which is loaded')
  assert.match(fencedHost.stdout, /why missing: loaded/u)
  checks += 1

  const served = await hostServing(200)
  const servedHost = await diagnose(served.base, good)
  assert.equal(servedHost.code, 0)
  assert.match(servedHost.stdout, /why missing: loaded/u)
  checks += 1

  const undeclared = await diagnose(served.base, absent)
  assert.equal(undeclared.code, 1, 'a profile that never declared the plugin cannot be loaded')
  assert.match(undeclared.stdout, /why missing: not installed/u)
  assert.match(undeclared.stdout, /FAIL profile depends on the plugin/u)
  checks += 1

  const dangling = await diagnose(served.base, unlinked)
  assert.equal(dangling.code, 1, 'a manifest without the link underneath loads nothing')
  assert.match(dangling.stdout, /why missing: not installed/u)
  checks += 1

  const closed = await hostServing(200)
  closed.server.close()
  const unreachable = await diagnose(closed.base, good)
  assert.equal(unreachable.code, 1)
  assert.match(unreachable.stdout, /why missing: the host is not answering/u)
  checks += 1

  for (const { server } of [missing, fenced, served]) server.close()
  console.log('why-missing: all checks passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}
