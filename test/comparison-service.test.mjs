import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { pageHandler } from '../comparison-service.js'
import comparison from '../page/compare.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const { port, option } = pkg.magpie.page.service
const host = '127.0.0.1:' + port
const since = Date.parse('2026-01-02T00:00:00Z')

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'auto-health-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const handler = pageHandler(directory, port)
  const get = path => handler(new Request('http://' + host + path, { headers: { host } }))
  const html = await (await get('/')).text()
  const key = html.match(/src="service-bridge.js" data-key="([^"]+)"/)[1]
  const report = (query = 'since=' + since + '&days=1', body = key, headers = {}) => handler(
    new Request('http://' + host + '/?' + query, {
      method: 'POST', body, headers: { host, origin: 'null', ...headers }
    })
  )
  return { directory, get, html, report }
}

test('the packaged service hosts the settings page and only its declared assets', async t => {
  assert.equal(option, 'comparisonPort')
  assert.ok(pkg.files.includes(pkg.main.slice(2)))
  const { html, get, report } = await fixture(t)
  assert.doesNotMatch(html, /_magpie\/bridge/)
  for (const path of ['app.js', 'service-bridge.js', 'compare.js', 'icon.svg', 'styles.css']) {
    assert.equal((await get('/' + path)).status, 200)
  }
  for (const path of ['usage.jsonl', 'package.json', 'comparison-service.js']) {
    assert.equal((await get('/' + path)).status, 404)
  }
  assert.equal((await get('/')).headers.get('Access-Control-Allow-Origin'), null)
  assert.equal((await report()).status, 404)
  assert.equal((await report(undefined, 'invalid')).status, 403)
  for (const headers of [{ origin: 'https://example.org' }, { host: 'example.org' }]) {
    assert.equal((await report(undefined, undefined, headers)).status, 403)
  }
  for (const query of ['days=1', 'since=10&days=2', 'since=NaN&days=7', 'days=30&since=' + (Date.now() + 60000)]) {
    assert.equal((await report(query)).status, 400)
  }
})

test('automatic comparison matches a local file, refreshes on append and returns aggregates only', async t => {
  const { directory, report } = await fixture(t)
  const row = (time, ttft) => JSON.stringify({
    t: new Date(time).toISOString(), status: 200, req: '分组', served: 'model',
    ttft_ms: ttft, ms: 3000, out: 100, session: 'private-session', provider: 'private-provider'
  })
  const log = Array.from({ length: 20 }, (_, i) => [row(since - i - 1, 2000), row(since + i, 1000)]).flat()
  const path = join(directory, 'usage.jsonl')
  await writeFile(path, 'bad\n' + log.slice(0, -1).join('\n'))
  const before = await (await report()).json()
  assert.equal(before.groups[0].metrics[0].gain, null)
  const content = 'bad\n' + log.join('\n')
  await writeFile(path, content)
  const response = await report()
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'null')
  const result = await response.json()
  assert.deepEqual(result, await comparison.report(new Blob([content]), since, 86400000))
  assert.equal(result.invalid, 1)
  assert.equal(result.groups[0].metrics[0].gain, 50)
  assert.deepEqual(Object.keys(result.groups[0]).sort(), ['metrics', 'model', 'request'])
  assert.doesNotMatch(JSON.stringify(result), /private-|ttft_ms|"rate"/)
})
