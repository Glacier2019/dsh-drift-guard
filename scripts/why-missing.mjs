#!/usr/bin/env node
// Answers one question: why does the panel say the host has no status route?
// The three causes are different problems with different fixes — not installed
// in the profile, installed but the symlink went stale, installed and reachable
// but the running process predates it — and a 404 alone cannot tell them apart.
//
// Usage: node scripts/why-missing.mjs [--base http://127.0.0.1:3080] [--profile web]

import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index < 0 ? fallback : argv[index + 1]
}

const base = option('base', 'http://127.0.0.1:3080').replace(/\/+$/u, '')
const profile = option('profile', 'web')
const here = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
const name = manifest.name

const findings = []
const note = (ok, label, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  findings.push({ ok, label })
}

// An absolute path lets a check point at a throwaway profile; a bare name is a
// profile under the user's DSH home, which is where `dsh plugin add` puts it.
const profileDir = profile.startsWith('/') ? profile : join(homedir(), '.dsh', 'profiles', profile)
const profileManifest = join(profileDir, 'package.json')

let declared = null
try {
  declared = JSON.parse(readFileSync(profileManifest, 'utf8'))
} catch (error) {
  console.log(`FAIL profile manifest readable — ${profileManifest}: ${error instanceof Error ? error.message : String(error)}`)
  console.log(`\nwhy missing: profile "${profile}" is not installed; run \`dsh plugin add ${name}\``)
  process.exit(1)
}
note(true, 'profile manifest readable', profileManifest)

const dependency = declared.dependencies?.[name] ?? declared.devDependencies?.[name] ?? null
note(dependency !== null, 'profile depends on the plugin', dependency ?? `no entry for ${name}`)

const bundles = Array.isArray(declared.dsh?.profile?.bundles) ? declared.dsh.profile.bundles : []
note(bundles.includes(name), 'profile lists the bundle', bundles.includes(name) ? `${bundles.length} bundles` : `not in ${bundles.length} bundles`)

// A manifest can name the plugin while the link underneath points at a moved or
// deleted checkout, which loads nothing and reports nothing.
const link = join(profileDir, 'node_modules', name)
let target = null
try {
  target = realpathSync(link)
} catch (error) {
  note(false, 'profile resolves the plugin to this checkout', `${link}: ${error instanceof Error ? error.message : String(error)}`)
}
if (target !== null) {
  const same = resolve(target) === resolve(here)
  note(same, 'profile resolves the plugin to this checkout', same ? target : `${target} (this checkout is ${here})`)
}

// The route answers 401 when it is registered behind the auth fence, so both
// 200 and 401 mean "this process has the plugin"; 404 means it never loaded.
let status = null
try {
  const response = await fetch(`${base}/drift-guard/status?session=probe`, { redirect: 'manual' })
  status = response.status
} catch (error) {
  console.log(`FAIL host reachable — ${base}: ${error instanceof Error ? error.message : String(error)}`)
  console.log('\nwhy missing: the host is not answering; start it with `dsh web` and pass its base url')
  process.exit(1)
}
note(status === 200 || status === 401, 'running host serves the status route', `status ${status}`)

const installed = findings.slice(0, 4).every((entry) => entry.ok)
const loaded = status === 200 || status === 401
// The profile is checked first because it is what the host reads at start: a
// host that answers while the profile never declared the plugin was started
// with some other profile, and calling that "loaded" would hide the mismatch.
const verdict = !installed
  ? `not installed — this profile does not resolve the plugin; run \`dsh plugin add ${here}\`${loaded ? ' (the host answered anyway: it was started with a different profile)' : ''}`
  : loaded
    ? 'loaded — the panel should render; a blank panel now means no brief is set, not a missing plugin'
    : 'installed but not loaded — the running process predates the install; restart it (`dsh web`) and reload the page'

console.log(`\nwhy missing: ${verdict}`)
// The exit code follows the verdict, not the probe: a host that answers while
// the profile never declared the plugin is still a profile that loads nothing.
process.exit(installed && loaded ? 0 : 1)
