/**
 * The three host seams a browser session depends on, exercised against the real
 * services instead of a stand-in: the status route registered on WebServer, the
 * package manifest the client module registry reads, and the composer slot the
 * panel renders into — a renamed slot would hide the panel without any error.
 *
 * The route answers 503 here because this context mounts no admission provider;
 * a host that has one answers 401 to the same anonymous request. Either way the
 * status route is not 404, which is what proves it registered.
 *
 * Run from the repository root:
 *   node --import tsx/esm plugins/dsh-drift-guard/test/host-check.mts
 */

import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { readFileSync } from 'node:fs'
import { parseDshClient } from '../../../packages/client/modules/src/client/manifest.ts'
import { inputBarChildren } from '../../../packages/client/ui-conversation/src/client/contract/slots.ts'
import * as DriftGuard from '../index.js'

const ctx = new Context()
await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
await ctx.plugin(DriftGuard, {})

const server = ctx.webServer
const port = server.listenedPort
if (port === undefined) throw new Error('webserver did not report a port')
const base = `http://127.0.0.1:${String(port)}`

const anonymous = await fetch(`${base}/drift-guard/status?session=probe`)
console.log('anonymous request:', anonymous.status, anonymous.headers.get('www-authenticate') ?? '')
const unknown = await fetch(`${base}/drift-guard/nothing-here`)
console.log('unknown path:', unknown.status)

await ctx.fiber.dispose()

if (anonymous.status === 404) {
  console.error('FAIL the status route is not registered: a request to it answers 404')
  process.exitCode = 1
} else if (unknown.status !== 404) {
  console.error(`FAIL expected 404 on an unknown path, got ${String(unknown.status)}`)
  process.exitCode = 1
} else {
  console.log('route check: status route is registered behind the auth fence')
}

// --- the client manifest the module registry reads -------------------------
const pkg: { name: string; exports?: Record<string, unknown>; dsh?: { client?: unknown } } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
)
const manifest = parseDshClient(pkg.name, pkg.dsh?.client)
if (manifest === undefined) {
  console.error('FAIL parseDshClient rejected the declared dsh.client block')
  process.exitCode = 1
} else if (pkg.exports?.['./client'] === undefined) {
  console.error('FAIL package.json has no "./client" export for the client bundle')
  process.exitCode = 1
} else {
  console.log(`manifest check: platform=${manifest.platform} immediately=${String(manifest.immediately)} inject=${manifest.inject.join(',')}`)
}

// --- the slot the panel renders into --------------------------------------
// A registration on a slot this version does not declare is accepted and then
// never rendered, so the panel disappears with nothing in the log. Compare the
// names the bundle registers with the children the input bar actually offers.
const panel = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const registered = [...panel.matchAll(/ctx\.slots\.inject\('([^']+)'/gu)].map((match) => match[1])
const declared = new Set(Object.keys(inputBarChildren))
const missing = registered.filter((name) => !declared.has(name))
if (registered.length === 0) {
  console.error('FAIL the client bundle registers no slot')
  process.exitCode = 1
} else if (missing.length > 0) {
  console.error(`FAIL the panel registers slot(s) this version does not declare: ${missing.join(', ')}`)
  process.exitCode = 1
} else {
  const dock = inputBarChildren['conversation.composer.dock' as keyof typeof inputBarChildren]
  console.log(`slot check: ${registered.join(',')} declared by this version, kind=${dock.kind}, scope=${dock.scope}`)
}
