import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { apply } from '../index.js'

const require = createRequire(new URL('../../../packages/client/ui-conversation/package.json', import.meta.url))
const { window } = new JSDOM('<main></main>')
Object.assign(globalThis, { window, document: window.document, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
const React = require('react')
const { createRoot } = require('react-dom/client')
const commands = new Map()
let response = () => ({ ok: true, value: undefined })
const lines = []
let route, Dock, plugin
apply({ on() {}, effect: fn => fn(), get() {}, inject([name], fn) {
  if (name === 'commands') fn({ commands: { register: def => commands.set(def.name, def) } })
  if (name === 'webServer') fn({ webServer: { register: def => { route = def } } })
} }, {})
window.__ModuleLoader__ = { load({ factory }) { plugin = factory(() => React) } }
await import('../client.js')
plugin.apply({ effect: fn => fn(), locale: { register() {} },
  slots: { inject: (_, fn) => fn(), register: (_, Component) => { Dock = Component } },
  remote: { commands: { async execute(id, line) {
    lines.push(line)
    if (response) return response()
    const [name, rawInput = ''] = line.slice(1).split(' ')
    const result = await commands.get(name).handler({ agent: { session: { id } }, rawInput })
    return { ok: true, value: { commandId: String(lines.length), result } }
  } } },
})
const root = createRoot(document.querySelector('main'))
const render = sessionId => React.act(async () => root.render(React.createElement(Dock, {
  sessionId, t: key => plugin.__test.dict.zh[key], useSession: select => select({ running: true }),
})))
const click = selector => React.act(async () => document.querySelector(selector).click())
const dock = '.dg-pill + .dg-switch'
const panel = '.dg-title + .dg-switch'
const labels = () => Array.from(document.querySelectorAll('.dg-switch'), node => node.textContent)
const pending = Promise.withResolvers()
window.fetch = () => pending.promise
await render('one')
assert.ok(document.querySelector(dock).disabled)
await React.act(async () => pending.resolve(Response.json({ config: {} })))
assert.deepEqual(labels(), ['重试'])
await click('.dg-pill')
assert.match(document.querySelector('[role=alert]').textContent, /状态未确认/)
window.fetch = async () => new Response('', { status: 503 })
await click(panel)
assert.deepEqual(labels(), ['重试', '重试'])
response = null
await click(dock)
assert.equal(lines.length, 0, 'a failed status read does not fall back to the switch command')
assert.deepEqual(labels(), ['重试', '重试'])
// A host without the status route (404) falls back to the switch command.
response = () => ({ ok: true, value: { result: { kind: 'success', text: 'off' } } })
window.fetch = async () => new Response('', { status: 404 })
await click(panel)
assert.equal(lines.at(-1), '/drift-guard-switch')
await React.act(async () => { await new Promise(resolve => { setTimeout(resolve, 0) }) })
assert.deepEqual(labels(), ['关', '关'])
response = () => ({ ok: true, value: { result: { kind: 'error', text: 'rejected' } } })
await click(panel)
assert.match(document.querySelector('[role=alert]').textContent, /未成功/)
window.fetch = url => route.resource(new Request(new URL(url, 'http://host')))
response = null
const count = lines.length
await click(panel)
assert.equal(lines.length, count)
assert.deepEqual(labels(), ['开', '开'])
const delayed = Promise.withResolvers()
response = () => delayed.promise
const schedule = window.setTimeout
let expire
window.setTimeout = fn => { expire = fn; return 0 }
await click(dock)
assert.ok(document.querySelector(panel).disabled)
assert.deepEqual(labels(), ['切换中…', '切换中…'])
await React.act(async () => expire())
window.setTimeout = schedule
assert.match(document.querySelector('[role=alert]').textContent, /超时/)
await click(dock)
await React.act(async () => delayed.resolve({ ok: true, value: { result: { kind: 'success', text: 'on' } } }))
assert.deepEqual(labels(), ['开', '开'])
response = null
await render('two')
assert.deepEqual(labels(), ['开'])
await render('one')
assert.deepEqual(labels(), ['开'])
await click(dock)
assert.deepEqual(labels(), ['关'])
assert.equal(document.querySelector('.dg-panel'), null)
// A panel that only read on a finished turn stayed blank when the dock was
// opened mid-turn, and the only way out was the refresh button; that reads as
// "the panel has no data". Opening it must read once regardless of `running`.
// Clearing must also work while the goal is derived: `status.goal` is null
// then, so gating the button on it left clear permanently disabled and the
// reader concluded the button did nothing.
let panelReads = 0
window.fetch = (url) => { panelReads += 1; return route.resource(new Request(new URL(url, 'http://host'))) }
response = () => ({ ok: true, value: { result: { kind: 'success', text: 'on' } } })
await render('three')
await React.act(async () => { await Promise.resolve() })
panelReads = 0
await click('.dg-pill')
assert.ok(panelReads > 0, 'opening the panel reads the status once, even while the session runs')
const clearButton = document.querySelectorAll('.dg-goalRow button')[1]
assert.equal(clearButton.disabled, false, 'and clearing stays available while the goal is derived')

await React.act(async () => root.unmount())
window.close()
console.log('Switch DOM: loading, legacy host, retry, both controls and session separation passed')
