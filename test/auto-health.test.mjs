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

test('evicts on 402 / Chinese balance errors, isolates unmanaged providers, and restores on 200', async () => {
  const seats = [
    { key: 'trae-cn/deepseek-v4.1-flash-max', weight: 3, known: false, account: { ref: 'acc-trae-1', provider: 'trae-cn' } },
    { key: 'wol/deepseek-v4.1-flash', weight: 2, known: false, account: { ref: 'acc-wol-1', provider: 'wol' } },
  ]
  const opts = { probeCooldownMs: 200 }
  strategies['weight-health']({}, seats)

  onResponse(
    { error: { message: '账户余额不足，请充值' } },
    { status: 403, options: opts, account: { ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' } }
  )
  assert.deepEqual(onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, { options: opts }), { skip: true })
  assert.equal(onAccount({ ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' }, { options: opts }), undefined)

  // Unmanaged provider outside weight-health group must never be skipped
  onResponse(
    { error: 'insufficient_quota' },
    { status: 402, options: opts, account: { ref: 'acc-ext-1', provider: 'ext-direct', model: 'claude' } }
  )
  assert.equal(onAccount({ ref: 'acc-ext-1', provider: 'ext-direct', model: 'claude' }, { options: opts }), undefined)

  // Total exhaustion -> Fail Fast (all skipped)
  onResponse(
    { error: 'insufficient_quota' },
    { status: 402, options: opts, account: { ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' } }
  )
  assert.deepEqual(onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, { options: opts }), { skip: true })
  assert.deepEqual(onAccount({ ref: 'acc-wol-1', provider: 'wol', model: 'deepseek-v4.1-flash' }, { options: opts }), { skip: true })

  // Successful probe restores immediately
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(
    onAccount({ ref: 'acc-trae-1', provider: 'trae-cn', model: 'deepseek-v4.1-flash-max' }, { options: opts }),
    undefined
  )
  onUsage(
    { provider: 'trae-cn', model: 'deepseek-v4.1-flash-max', status: 200, ms: 2000, out: 120, account: { ref: 'acc-trae-1' } },
    opts
  )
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

test('half-open probing seats rank after healthy seats and before cooling seats', async () => {
  const seats = [
    { key: 'mix-h/m1', weight: 3, account: { ref: 'acc-mix-h', provider: 'mix-h' } },
    { key: 'mix-p/m1', weight: 3, account: { ref: 'acc-mix-p', provider: 'mix-p' } },
    { key: 'mix-c/m1', weight: 3, account: { ref: 'acc-mix-c', provider: 'mix-c' } },
  ]
  const shortOpts = { circuitThreshold: 2, circuitCooldownMs: 60 }
  const longOpts = { circuitThreshold: 2, circuitCooldownMs: 600_000 }
  strategies['weight-health']({}, seats, longOpts)

  // Trip seat 1 with a short cooldown and seat 2 with a long one
  onUsage({ provider: 'mix-p', model: 'm1', status: 499, ms: 21000, out: 0 }, shortOpts)
  onUsage({ provider: 'mix-p', model: 'm1', status: 499, ms: 21000, out: 0 }, shortOpts)
  onUsage({ provider: 'mix-c', model: 'm1', status: 499, ms: 21000, out: 0 }, longOpts)
  onUsage({ provider: 'mix-c', model: 'm1', status: 499, ms: 21000, out: 0 }, longOpts)

  // Wait for seat 1's cooldown to elapse, then admit its single half-open probe
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    onAccount({ ref: 'acc-mix-p', provider: 'mix-p', model: 'm1', known: true, used: 10 }, { options: longOpts }),
    undefined
  )

  // Healthy first, then the in-flight probe, then the still-cooling seat
  assert.deepEqual(strategies['weight-health']({}, seats, longOpts), [0, 1, 2])
  // A concurrent request to the probing seat is still skipped
  assert.deepEqual(
    onAccount({ ref: 'acc-mix-p', provider: 'mix-p', model: 'm1', known: true, used: 10 }, { options: longOpts }),
    { skip: true }
  )
})

test('does not unlock cooling seats while a half-open probe is in flight', async () => {
  const seats = [
    { key: 'npu-p/m1', weight: 3, account: { ref: 'acc-npu-p', provider: 'npu-p' } },
    { key: 'npu-c/m1', weight: 3, account: { ref: 'acc-npu-c', provider: 'npu-c' } },
  ]
  const shortOpts = { circuitThreshold: 2, circuitCooldownMs: 60 }
  const longOpts = { circuitThreshold: 2, circuitCooldownMs: 600_000 }
  strategies['weight-health']({}, seats, longOpts)

  onUsage({ provider: 'npu-p', model: 'm1', status: 499, ms: 21000, out: 0 }, shortOpts)
  onUsage({ provider: 'npu-p', model: 'm1', status: 499, ms: 21000, out: 0 }, shortOpts)
  onUsage({ provider: 'npu-c', model: 'm1', status: 499, ms: 21000, out: 0 }, longOpts)
  onUsage({ provider: 'npu-c', model: 'm1', status: 499, ms: 21000, out: 0 }, longOpts)

  await new Promise((r) => setTimeout(r, 90))
  // Seat 0 cooldown elapsed -> admit its probe (now in-flight probing)
  assert.equal(
    onAccount({ ref: 'acc-npu-p', provider: 'npu-p', model: 'm1', known: true, used: 10 }, { options: longOpts }),
    undefined
  )

  // Only probing (0) + cooling (1) remain: probing goes first, cooling is NOT unlocked
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(strategies['weight-health']({}, seats, longOpts), [0, 1])
  }
  assert.deepEqual(
    onAccount({ ref: 'acc-npu-c', provider: 'npu-c', model: 'm1', known: true, used: 10 }, { options: longOpts }),
    { skip: true }
  )
})

test('onEvent evicts on structured billing codes, Chinese arrears messages, and status 402', () => {
  const seats = [
    { key: 'sse2-a/m1', weight: 4, account: { ref: 'acc-sse2-a', provider: 'sse2-a' } },
    { key: 'sse2-b/m1', weight: 4, account: { ref: 'acc-sse2-b', provider: 'sse2-b' } },
    { key: 'sse2-c/m1', weight: 4, account: { ref: 'acc-sse2-c', provider: 'sse2-c' } },
  ]
  strategies['weight-health']({}, seats)

  onEvent(
    { type: 'error', error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } },
    { account: { ref: 'acc-sse2-a', provider: 'sse2-a', model: 'm1' } }
  )
  onEvent(
    { type: 'error', error: { message: '账户欠费，请充值后继续使用' } },
    { account: { ref: 'acc-sse2-b', provider: 'sse2-b', model: 'm1' } }
  )
  onEvent(
    { type: 'error', error: { status: 402, message: 'payment required' } },
    { account: { ref: 'acc-sse2-c', provider: 'sse2-c', model: 'm1' } }
  )

  assert.deepEqual(onAccount({ ref: 'acc-sse2-a', provider: 'sse2-a', model: 'm1' }, {}), { skip: true })
  assert.deepEqual(onAccount({ ref: 'acc-sse2-b', provider: 'sse2-b', model: 'm1' }, {}), { skip: true })
  assert.deepEqual(onAccount({ ref: 'acc-sse2-c', provider: 'sse2-c', model: 'm1' }, {}), { skip: true })
})

test('onEvent ignores non-billing SSE errors such as rate limits and invalid requests', () => {
  const seats = [
    { key: 'sse3-a/m1', weight: 4, account: { ref: 'acc-sse3-a', provider: 'sse3-a' } },
    { key: 'sse3-b/m1', weight: 4, account: { ref: 'acc-sse3-b', provider: 'sse3-b' } },
    { key: 'sse3-c/m1', weight: 4, account: { ref: 'acc-sse3-c', provider: 'sse3-c' } },
  ]
  strategies['weight-health']({}, seats)

  // Throttling class must never evict even when the message mentions quota
  onEvent(
    { type: 'error', error: { type: 'rate_limit_error', message: 'TPM quota exceeded, retry after 5s' } },
    { account: { ref: 'acc-sse3-a', provider: 'sse3-a', model: 'm1' } }
  )
  // Client validation error mentioning "balance" must not evict
  onEvent(
    {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Invalid parameter: balance is required', param: 'balance' },
    },
    { account: { ref: 'acc-sse3-b', provider: 'sse3-b', model: 'm1' } }
  )
  // Transient throttle wording without a structured type/code must not evict
  onEvent(
    { type: 'error', error: { message: 'TPM quota exceeded, retry after 5s' } },
    { account: { ref: 'acc-sse3-c', provider: 'sse3-c', model: 'm1' } }
  )

  assert.equal(onAccount({ ref: 'acc-sse3-a', provider: 'sse3-a', model: 'm1' }, {}), undefined)
  assert.equal(onAccount({ ref: 'acc-sse3-b', provider: 'sse3-b', model: 'm1' }, {}), undefined)
  assert.equal(onAccount({ ref: 'acc-sse3-c', provider: 'sse3-c', model: 'm1' }, {}), undefined)
})

test('auth failure circuit is isolated per account and does not bench healthy siblings on the same model', () => {
  const seats = [
    { key: 'iso/m1', weight: 5, account: { ref: 'acc-iso-a', provider: 'iso', model: 'm1' } },
    { key: 'iso/m1#b', weight: 5, account: { ref: 'acc-iso-b', provider: 'iso', model: 'm1' } },
  ]
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000 }
  strategies['weight-health']({}, seats, opts)

  onResponse({ error: 'invalid_api_key' }, { status: 401, options: opts, account: { ref: 'acc-iso-a', provider: 'iso', model: 'm1' } })
  assert.deepEqual(onAccount({ ref: 'acc-iso-a', provider: 'iso', model: 'm1' }, { options: opts }), { skip: true })
  assert.equal(onAccount({ ref: 'acc-iso-b', provider: 'iso', model: 'm1' }, { options: opts }), undefined)

  const order = strategies['weight-health']({}, seats, opts)
  assert.equal(order.length, 2)
  assert.equal(order[0], 1)
})

test('the same auth failure reported by onResponse and onUsage is counted once (no doubled cooldown)', async () => {
  const seats = [{ key: 'dup/m1', weight: 5, account: { ref: 'acc-dup-1', provider: 'dup', model: 'm1' } }]
  const opts = { circuitThreshold: 2, circuitCooldownMs: 120 }
  strategies['weight-health']({}, seats, opts)

  onResponse({ error: 'invalid_api_key' }, { status: 401, options: opts, account: { ref: 'acc-dup-1', provider: 'dup', model: 'm1' } })
  onUsage({ provider: 'dup', model: 'm1', status: 401, account: { ref: 'acc-dup-1' } }, opts)
  assert.deepEqual(onAccount({ ref: 'acc-dup-1', provider: 'dup', model: 'm1' }, { options: opts }), { skip: true })

  // Base cooldown is 120ms; a doubled cooldown (240ms) would still be cooling after 160ms.
  await new Promise((r) => setTimeout(r, 160))
  assert.equal(onAccount({ ref: 'acc-dup-1', provider: 'dup', model: 'm1' }, { options: opts }), undefined)
})

test('stale HTTP 200 usage after SSE 402 eviction does not restore before the half-open probe', async () => {
  const seats = [{ key: 'sse402/m1', weight: 5, account: { ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' } }]
  const opts = { probeCooldownMs: 200 }
  strategies['weight-health']({}, seats, opts)

  onEvent(
    { type: 'error', error: { status: 402, message: 'payment required' } },
    { options: opts, account: { ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' } }
  )
  assert.deepEqual(onAccount({ ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' }, { options: opts }), { skip: true })

  // In-flight request finishes 200 with output during cooldown: must NOT clear eviction
  onUsage(
    { provider: 'sse402', model: 'm1', status: 200, ms: 1500, ttft_ms: 500, out: 150, account: { ref: 'acc-sse402-1' } },
    opts
  )
  assert.deepEqual(onAccount({ ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' }, { options: opts }), { skip: true })

  // Cooldown elapses: onAccount admits a single probe; its 200 restores the account
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(onAccount({ ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' }, { options: opts }), undefined)
  onUsage(
    { provider: 'sse402', model: 'm1', status: 200, ms: 1500, ttft_ms: 500, out: 150, account: { ref: 'acc-sse402-1' } },
    opts
  )
  assert.equal(onAccount({ ref: 'acc-sse402-1', provider: 'sse402', model: 'm1' }, { options: opts }), undefined)
})
