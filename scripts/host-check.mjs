#!/usr/bin/env node
// Checks a running host for the three facts that only a running host can show:
// the status route answers, the client bundle is advertised, and that bundle
// serves. The panel's own pixels still need a human; this covers the rest.
//
// Usage: node scripts/host-check.mjs --base http://127.0.0.1:3080 [--token <boot token>] [--session probe]

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index < 0 ? fallback : argv[index + 1]
}

const base = (option('base', 'http://127.0.0.1:3080')).replace(/\/+$/u, '')
const token = option('token', '')
const session = option('session', 'probe')

import { readFileSync } from 'node:fs'

// The browser gets whatever bytes the host serves; comparing them with the
// file in this checkout is what makes "the panel you tested is the panel that
// runs" a fact rather than an assumption.
const localClient = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const failures = []
const note = (ok, label, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  if (!ok) failures.push(label)
}

/** Reads Set-Cookie pairs into one Cookie header value. */
const cookieOf = (response) => (response.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(';')[0])
  .filter((value) => value.length > 0)
  .join('; ')

const request = async (path, cookie = '') => {
  try {
    return await fetch(base + path, {
      redirect: 'manual',
      headers: cookie.length > 0 ? { cookie } : {},
    })
  } catch (error) {
    console.log(`FAIL ${base}${path} — ${error instanceof Error ? error.message : String(error)}`)
    console.log('\nhost check: the host is not reachable; start it with `dsh web` and pass its base url')
    process.exit(1)
  }
}

let cookie = ''
if (token.length > 0) {
  const boot = await request(`/?token=${encodeURIComponent(token)}`)
  cookie = cookieOf(boot)
  note(boot.status < 400, 'boot with the token', `status ${boot.status}`)
}

const status = await request(`/drift-guard/status?session=${encodeURIComponent(session)}`, cookie)
if (status.status === 401 && token.length === 0) {
  note(true, 'status route is registered', '401 without a token: present, behind the auth fence')
  console.log('\nPass --token <the token `dsh web` printed> to check the payload too.')
  process.exit(0)
}
note(status.status === 200, 'status route answers 200', `status ${status.status}`)
const payload = status.status === 200 ? await status.json() : {}
for (const key of ['config', 'anchors', 'subgoals', 'stats', 'log']) {
  note(key in payload, `payload carries ${key}`)
}
note(typeof payload.config?.checkTiming === 'string', 'config names the check timing', payload.config?.checkTiming)

// The shell names the bundle it wants; following that reference is the check.
// The `??` combo route answers only with the `&rev=` suffix the shell carries.
const shell = await request('/', cookie)
const html = shell.status === 200 ? await shell.text() : ''
const reference = /(plugins\/\?\?[^"'\s>]*dsh-drift-guard\/client\.js[^"'\s>]*)/u.exec(html)?.[1] ?? ''
note(reference.length > 0, 'app shell advertises the client bundle')

const asset = reference.length > 0 ? await request(`/${reference.replaceAll('&amp;', '&')}`, cookie) : null
const code = asset !== null && asset.status === 200 ? await asset.text() : ''
note(asset?.status === 200, 'client bundle serves', `status ${asset?.status ?? 'skipped'}, ${code.length} chars of the combo payload the shell asked for`)
note(code.includes('driftGuard'), 'bundle registers the driftGuard locale namespace')
note(code.includes(localClient), 'served bundle carries this checkout\'s client.js verbatim', `${localClient.length} chars`)

console.log(failures.length === 0 ? '\nhost check: all checks passed' : `\nhost check: ${failures.length} failed`)
process.exit(failures.length === 0 ? 0 : 1)
