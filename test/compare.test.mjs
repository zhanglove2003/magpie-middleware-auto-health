import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// The sandbox loads classic scripts, including when the host inlines the page.
const script = readFileSync(new URL('../page/compare.js', import.meta.url), 'utf8')
const { readLog, summarize } = runInNewContext(script + '\nSpeedComparison', { TextDecoder })
const cut = Date.parse('2026-05-20T12:00:00+08:00')
const span = 86400000
const row = (offset, extra) => ({
  t: new Date(cut + offset).toISOString(), model: 'a', req: 'chat',
  status: 200, ttft_ms: 1000, ms: 3000, out: 100, ...extra
})
const log = rows => new Blob([rows.map(r => JSON.stringify(r)).join('\r\n')])
const pair = (a, b, n = 20) => Array.from({ length: n }, (_, i) =>
  [row(-i - 1, a), row(i, b)]).flat()

test('uses half-open windows and separates request names and served models', async () => {
  const file = log([row(-span - 1), row(-span), row(0), row(span - 1), row(span),
    row(0, { req: 'other' }), row(0, { served: 'b' })])
  const { groups } = await readLog(file, cut, span)
  assert.equal(groups.length, 3)
  assert.equal(groups[0].before.ttft.length, 1)
  assert.equal(groups[0].after.ttft.length, 2)
  assert.ok(groups.some(g => g.request === 'other'))
  assert.ok(groups.some(g => g.model === 'b'))
  assert.equal(summarize(groups[0])[0].gain, null)
})

test('compares medians and nearest-rank P90, including regressions and ties', async () => {
  const rows = pair({ ttft_ms: 2000, ms: 4000 }, { ttft_ms: 1200, ms: 2200 })
  for (let i = 1; i <= 5; i += 2) Object.assign(rows[i], { ttft_ms: 3000, ms: 4000 })
  const { groups } = await readLog(log(rows), cut, span)
  const [wait, speed, p90] = summarize(groups[0])
  assert.equal(wait.gain, 40)
  assert.equal(speed.before, 50)
  assert.equal(speed.after, 100)
  assert.equal(speed.gain, 100)
  assert.equal(p90.gain, -50)
  const slower = await readLog(log(pair({}, { ms: 5000 })), cut, span)
  const [same, drop] = summarize(slower.groups[0])
  assert.equal(same.gain, 0)
  assert.equal(drop.gain, -50)
})

test('filters non-final, failed, empty and unmeasured rows, with a separate sample floor per metric', async () => {
  const rows = pair({}, {}, 19)
  const bad = [{ status: 500 }, { rejected: true }, { handed_on: true }, { out: 0 },
    { ttft_ms: 0 }, { ttft_ms: undefined }, { ttft_ms: 4000 }, { t: 'invalid' }]
  rows.push(...bad.map(fields => row(0, fields)), row(-1, { out: 10 }), row(0, { ms: 1100 }))
  const { groups } = await readLog(log(rows), cut, span)
  const [latency, speed] = summarize(groups[0])
  assert.deepEqual([...latency.counts], [20, 20])
  assert.equal(latency.gain, 0)
  assert.deepEqual([...speed.counts], [19, 19])
  assert.equal(speed.gain, null)
})

test('does not count reasoning twice or attribute hidden reasoning to the visible answer', async () => {
  const { groups } = await readLog(log([
    row(-1, { reasoning: 50, first_reasoning_ms: 1000 }),
    row(1, { reasoning: 50, first_text_ms: 2000 }),
    row(2, { reasoning: 50 }), row(3, { out: 6000 })
  ]), cut, span)
  assert.deepEqual([...groups[0].before.rate], [50])
  assert.deepEqual([...groups[0].after.rate], [50])
})

test('keeps split UTF-8, skips malformed lines and cancels stale file reads', async () => {
  const line = JSON.stringify(row(0, { req: '分组' }))
  const prefix = 'bad\n'
  const pad = ' '.repeat(512 * 1024 - prefix.length - line.indexOf('分组') - 1)
  const file = new Blob([prefix, pad, line])
  const result = await readLog(file, cut, span)
  assert.equal(result.invalid, 1)
  assert.equal(result.groups[0].request, '分组')
  assert.equal(await readLog(file, cut, span, () => false), null)
  assert.equal((await readLog(new Blob(), cut, span)).groups.length, 0)
})
