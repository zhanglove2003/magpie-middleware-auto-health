import test from 'node:test'
import assert from 'node:assert/strict'
import { onAccount, onResponse, onUsage, strategies } from '../auto-health.middleware.js'

const futureSoon = () => Date.now() + 3600_000

function sampleFirst(seats, n = 2000) {
  const counts = new Array(seats.length).fill(0)
  for (let i = 0; i < n; i++) {
    const order = strategies['weight-health']({}, seats)
    assert.equal(order.length, seats.length)
    assert.equal(new Set(order).size, seats.length)
    counts[order[0]]++
  }
  return counts.map((c) => c / n)
}

test('evicts known exhausted seat and restores automatically when credits return', () => {
  const soon = futureSoon()
  const exhaustedSeats = [
    { key: 'workbuddy/deepseek-v4.1-flash', weight: 5, known: true, used: 100, soon, account: { ref: 'acc-wb-1', provider: 'workbuddy' } },
    { key: 'workbuddy-ai/deepseek-v4.1-flash-sg', weight: 5, known: true, used: 25, soon, account: { ref: 'acc-wbai-1', provider: 'workbuddy-ai' } },
  ]

  const order = strategies['weight-health']({}, exhaustedSeats)
  assert.deepEqual(order, [1, 0])
  assert.deepEqual(onAccount({ ref: 'acc-wb-1', provider: 'workbuddy', model: 'deepseek-v4.1-flash' }, {}), { skip: true })
  assert.equal(onAccount({ ref: 'acc-wbai-1', provider: 'workbuddy-ai', model: 'deepseek-v4.1-flash-sg' }, {}), undefined)

  // Credits restored after check-in / reset
  const restoredSeats = [
    { key: 'workbuddy/deepseek-v4.1-flash', weight: 5, known: true, used: 40, soon, account: { ref: 'acc-wb-1', provider: 'workbuddy' } },
    { key: 'workbuddy-ai/deepseek-v4.1-flash-sg', weight: 5, known: true, used: 25, soon, account: { ref: 'acc-wbai-1', provider: 'workbuddy-ai' } },
  ]
  strategies['weight-health']({}, restoredSeats)
  assert.equal(onAccount({ ref: 'acc-wb-1', provider: 'workbuddy', model: 'deepseek-v4.1-flash' }, {}), undefined)
})

test('evicts on 402 / Chinese balance errors, isolates unmanaged providers, and restores on 200', () => {
  const seats = [
    { key: 'trae-cn/deepseek-v4.1-flash-max', weight: 3, known: false, account: { ref: 'acc-trae-1', provider: 'trae-cn' } },
    { key: 'wol/deepseek-v4.1-flash', weight: 2, known: false, account: { ref: 'acc-wol-1', provider: 'wol' } },
  ]
  strategies['weight-health']({}, seats)

  onResponse(
    { error: { message: '账户余额不足，请充值' } },
    { status: 403, account: { ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' } }
  )
  assert.deepEqual(onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, {}), { skip: true })
  assert.equal(onAccount({ ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' }, {}), undefined)

  // Unmanaged provider outside weight-health group must never be skipped
  onResponse(
    { error: 'insufficient_quota' },
    { status: 402, account: { ref: 'acc-ext-1', provider: 'ext-direct', model: 'claude' } }
  )
  assert.equal(onAccount({ ref: 'acc-ext-1', provider: 'ext-direct', model: 'claude' }, {}), undefined)

  // Total exhaustion -> Fail Fast (all skipped)
  onResponse(
    { error: 'insufficient_quota' },
    { status: 402, account: { ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' } }
  )
  assert.deepEqual(onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, {}), { skip: true })
  assert.deepEqual(onAccount({ ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' }, {}), { skip: true })

  // Successful probe restores immediately
  onUsage({ provider: 'trae-cn', model: 'deepseek-v4.1-flash-max', status: 200, ms: 2000, out: 120, account: { ref: 'acc-trae-1' } })
  assert.equal(onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, {}), undefined)
})

test('ignores 400 and short 499, isolates workbuddy from workbuddy-ai, penalizes empty 200, and recovers on valid 200', () => {
  const seats = [
    { key: 'alpha/model-a', weight: 5 },
    { key: 'alpha-pro/model-a', weight: 5 },
    { key: 'beta/model-fast', weight: 3 },
    { key: 'beta/model-slow', weight: 3 },
  ]

  for (let i = 0; i < 4; i++) {
    onUsage({ provider: 'alpha', model: 'model-a', status: 400, ms: 150, out: 0 })
    onUsage({ provider: 'alpha', model: 'model-a', status: 499, ms: 700, out: 0 })
  }
  let rates = sampleFirst(seats)
  assert.ok(rates[0] > 0.22 && rates[1] > 0.22, '400 and short 499 should not penalize')

  // Stall 499 on alpha must not affect alpha-pro
  for (let i = 0; i < 3; i++) {
    onUsage({ provider: 'alpha', model: 'model-a', status: 499, ms: 14800, out: 0 })
  }
  rates = sampleFirst(seats)
  assert.ok(rates[0] < 0.05, 'stalled alpha should be penalized')
  assert.ok(rates[1] > 0.35, 'alpha-pro must remain isolated from alpha')

  // Valid 200s recover alpha rapidly
  for (let i = 0; i < 3; i++) {
    onUsage({ provider: 'alpha', model: 'model-a', status: 200, ms: 2400, ttft_ms: 2000, out: 300 })
  }
  rates = sampleFirst(seats)
  assert.ok(rates[0] > 0.22, 'alpha should recover after 200s')

  // Empty 200 penalizes only the affected model
  for (let i = 0; i < 3; i++) {
    onUsage({ provider: 'beta', model: 'model-slow', status: 200, ms: 4000, out: 0, reasoning: 0 })
  }
  rates = sampleFirst(seats)
  assert.ok(rates[3] < rates[2] * 0.5, 'empty-200 model should drop well below sibling model')
})

test('circuit breaker trips after 2 consecutive stalls (even on known-quota accounts), breaks session affinity, probes after cooldown, and recovers on 200', async () => {
  const soon = futureSoon()
  const seats = [
    { key: 'cb-trae/deepseek-max', weight: 5, known: true, used: 20, soon, account: { ref: 'acc-cb-1', provider: 'cb-trae' } },
    { key: 'cb-wb/deepseek-sg', weight: 2, known: true, used: 30, soon, account: { ref: 'acc-cb-2', provider: 'cb-wb' } },
  ]
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60 }
  strategies['weight-health']({}, seats, opts)

  // 1st stall does NOT trip circuit yet (preserves prompt cache on single glitch)
  onUsage({ provider: 'cb-trae', model: 'deepseek-max', status: 499, ms: 21000, out: 0 }, opts)
  assert.equal(
    onAccount({ ref: 'acc-cb-1', provider: 'cb-trae', model: 'deepseek-max', known: true, used: 20 }, { options: opts }),
    undefined
  )

  // 2nd consecutive stall trips circuit -> onAccount returns skip:true even with known quota
  onUsage({ provider: 'cb-trae', model: 'deepseek-max', status: 499, ms: 22000, out: 0 }, opts)
  assert.deepEqual(
    onAccount({ ref: 'acc-cb-1', provider: 'cb-trae', model: 'deepseek-max', known: true, used: 20 }, { options: opts }),
    { skip: true }
  )
  // Healthy sibling stays active and is ranked first
  assert.deepEqual(strategies['weight-health']({}, seats, opts), [1, 0])
  assert.equal(
    onAccount({ ref: 'acc-cb-2', provider: 'cb-wb', model: 'deepseek-sg', known: true, used: 30 }, { options: opts }),
    undefined
  )

  // After cooldown, only 1 half-open probe is allowed; concurrent 2nd call still skips
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(
    onAccount({ ref: 'acc-cb-1', provider: 'cb-trae', model: 'deepseek-max', known: true, used: 20 }, { options: opts }),
    undefined
  )
  assert.deepEqual(
    onAccount({ ref: 'acc-cb-1', provider: 'cb-trae', model: 'deepseek-max', known: true, used: 20 }, { options: opts }),
    { skip: true }
  )

  // Probe succeeds -> circuit closes immediately
  onUsage({ provider: 'cb-trae', model: 'deepseek-max', status: 200, ms: 3000, ttft_ms: 1200, out: 200 }, opts)
  assert.equal(
    onAccount({ ref: 'acc-cb-1', provider: 'cb-trae', model: 'deepseek-max', known: true, used: 20 }, { options: opts }),
    undefined
  )
})

test('when all non-exhausted seats are circuit-open, unlocks the earliest-expiring seat instead of deadlocking', () => {
  const seats = [
    { key: 'pool-a/m1', weight: 3, account: { ref: 'acc-pa', provider: 'pool-a' } },
    { key: 'pool-b/m1', weight: 3, account: { ref: 'acc-pb', provider: 'pool-b' } },
  ]
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000 }
  strategies['weight-health']({}, seats, opts)

  // Trip both
  onUsage({ provider: 'pool-a', model: 'm1', status: 502, ms: 5000, out: 0 }, opts)
  onUsage({ provider: 'pool-a', model: 'm1', status: 502, ms: 5000, out: 0 }, opts)
  onUsage({ provider: 'pool-b', model: 'm1', status: 502, ms: 5000, out: 0 }, opts)
  onUsage({ provider: 'pool-b', model: 'm1', status: 502, ms: 5000, out: 0 }, opts)

  // Strategy unlocks earliest-expiring (index 0) and places it first
  const order = strategies['weight-health']({}, seats, opts)
  assert.equal(order[0], 0)
  assert.equal(onAccount({ ref: 'acc-pa', provider: 'pool-a', model: 'm1' }, { options: opts }), undefined)
  assert.deepEqual(onAccount({ ref: 'acc-pb', provider: 'pool-b', model: 'm1' }, { options: opts }), { skip: true })
})

import { events, onEvent } from '../auto-health.middleware.js'

test('trips circuit immediately on deterministic 401/403 auth errors', () => {
  const seats = [
    { key: 'auth-p1/m1', weight: 5, account: { ref: 'acc-auth-1', provider: 'auth-p1' } },
    { key: 'auth-p2/m1', weight: 5, account: { ref: 'acc-auth-2', provider: 'auth-p2' } },
  ]
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000 }
  strategies['weight-health']({}, seats, opts)

  onResponse({ error: 'invalid_api_key' }, { status: 401, account: { ref: 'acc-auth-1', provider: 'auth-p1', model: 'm1' } })
  assert.deepEqual(
    onAccount({ ref: 'acc-auth-1', provider: 'auth-p1', model: 'm1' }, { options: opts }),
    { skip: true }
  )
  assert.deepEqual(strategies['weight-health']({}, seats, opts), [1, 0])
})

test('onEvent detects SSE quota errors and evicts immediately', () => {
  assert.ok(Array.isArray(events) && events.includes('error'))
  const seats = [
    { key: 'sse-p1/m1', weight: 4, account: { ref: 'acc-sse-1', provider: 'sse-p1' } },
    { key: 'sse-p2/m1', weight: 4, account: { ref: 'acc-sse-2', provider: 'sse-p2' } },
  ]
  strategies['weight-health']({}, seats)

  onEvent(
    { type: 'error', error: { message: '当前账户积分已用完，请充值' } },
    { account: { ref: 'acc-sse-1', provider: 'sse-p1', model: 'm1' } }
  )
  assert.deepEqual(
    onAccount({ ref: 'acc-sse-1', provider: 'sse-p1', model: 'm1' }, {}),
    { skip: true }
  )
  assert.equal(
    onAccount({ ref: 'acc-sse-2', provider: 'sse-p2', model: 'm1' }, {}),
    undefined
  )
})

test('reads camelCase ttftMs and heavily deprioritizes sluggish seats', () => {
  const seats = [
    { key: 'spd-fast/m1', weight: 3 },
    { key: 'spd-slow/m1', weight: 3 },
  ]
  const opts = { ttftBaseMs: 2000 }
  for (let i = 0; i < 4; i++) {
    onUsage({ provider: 'spd-fast', model: 'm1', status: 200, ms: 2000, ttftMs: 500, out: 100 }, opts)
    onUsage({ provider: 'spd-slow', model: 'm1', status: 200, ms: 16000, ttftMs: 14000, out: 100 }, opts)
  }
  const counts = [0, 0]
  for (let i = 0; i < 1000; i++) {
    const order = strategies['weight-health']({}, seats, opts)
    counts[order[0]]++
  }
  assert.ok(counts[0] > 900, `expected fast seat to win >90% of picks, got ${counts[0]}/1000`)
})
