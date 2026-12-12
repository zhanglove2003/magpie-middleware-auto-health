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
