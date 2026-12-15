#!/usr/bin/env node
/**
 * Records the moment the acceptance page's last column was observed, beside the
 * digests of the two files whose behaviour that column reports on.
 *
 * The page prints the moment; `test/run.mjs` holds it to the digests in
 * `docs/observed.json`. A timestamp on its own says when a run happened but not
 * which code it saw, so a page could still report a run from before the code
 * beside it. Digests answer that without depending on a modification time: a
 * restored backup keeps its digest, and a check that fails on a restored file
 * would be reporting the clock rather than the code.
 *
 * Run it after the acceptance layers pass, at the moment they passed:
 *   node scripts/observe.mjs           # writes docs/observed.json
 *   node scripts/observe.mjs --print   # prints the moment instead
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('../', import.meta.url).pathname
const files = ['index.js', 'client.js']

// `new Date()` is UTC; the page prints the local moment this machine observes.
const local = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, '+08:00')

const record = { at: local, files: {} }
for (const file of files) {
  record.files[file] = createHash('sha256').update(readFileSync(`${root}${file}`)).digest('hex')
}

const print = process.argv.includes('--print')
if (print) {
  process.stdout.write(`${local}\n`)
} else {
  writeFileSync(`${root}docs/observed.json`, `${JSON.stringify(record, null, 2)}\n`)
  process.stdout.write(`docs/observed.json: ${record.at}\n`)
  for (const file of files) process.stdout.write(`  ${file} ${record.files[file].slice(0, 12)}\n`)
}
