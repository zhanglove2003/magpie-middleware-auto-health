import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const middlewareUrl = pathToFileURL(path.join(__dirname, '..', 'auto-health.middleware.js')).href

let instanceSeq = 0
// Each query string forces a brand-new module instance, simulating Magpie's isolated runtimes.
const fresh = () => import(`${middlewareUrl}?instance=${++instanceSeq}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function seat(provider, opts = {}) {
  return {
    key: opts.key ?? provider,
    account: opts.account ?? false,
    known: opts.known ?? false,
    learns: opts.learns ?? false,
    used: opts.used ?? 0,
    soon: opts.soon ?? [],
    weight: opts.weight ?? 1,
    resting: opts.resting ?? false,
    tokens: opts.tokens ?? 0,
  }
}

// Mirrors the official usageRow shape (provider/providerAccount/providerKeyId/output/reasoning/time/rejected).
function row(opts = {}) {
  const out = {
    time: opts.time ?? Date.now(),
    operation: 'chat',
    agent: 'test',
    provider: opts.provider ?? 'workbuddy',
    providerKeyName: 'k',
    callerKeyId: 'caller',
    callerKeyName: 'caller',
    model: opts.model ?? 'model-a',
    requested: opts.model ?? 'model-a',
    served: opts.model ?? 'model-a',
    input: 10,
    output: opts.output ?? 10,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: opts.reasoning ?? 0,
    ms: opts.ms ?? 100,
    ttftMs: opts.ttftMs ?? 50,
    status: opts.status ?? 200,
    errType: '',
    kind: 'chat',
    rejected: opts.rejected ?? false,
    tries: 1,
    cost: 0,
  }
  if (opts.account !== undefined) out.providerAccount = opts.account
  if (opts.keyId !== undefined) out.providerKeyId = opts.keyId
  return out
}

function assertPermutation(order, n) {
  assert.equal(order.length, n)
  assert.equal(new Set(order).size, n)
  for (const v of order) {
    assert.ok(Number.isInteger(v), `not an integer: ${v}`)
    assert.ok(v >= 0 && v < n, `out of range: ${v}`)
  }
}

function firstCount(strategy, seats, n = 100) {
  const counts = new Array(seats.length).fill(0)
  for (let i = 0; i < n; i++) {
    const order = strategy({}, seats)
    assertPermutation(order, seats.length)
    counts[order[0]]++
  }
  return counts
}

test('exports only strategy-runtime hooks (no request-runtime hooks)', async () => {
  const mod = await fresh()
  assert.deepEqual(Object.keys(mod).sort(), ['onUsage', 'strategies'])
  assert.equal(typeof mod.onUsage, 'function')
  assert.equal(typeof mod.strategies['weight-health'], 'function')
})

test('strategy and onUsage share state within one instance; separate instances are isolated', async () => {
  const a = await fresh()
  const b = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  a.strategies['weight-health']({}, seats, opts)
  b.strategies['weight-health']({}, seats, opts)

  // State written by onUsage is visible to the strategy in the same runtime.
  a.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  assert.deepEqual(a.strategies['weight-health']({}, seats, opts), [1, 0])

  // A second module instance (another Magpie runtime) never sees instance a's state.
  let aFirstInB = 0
  for (let i = 0; i < 100; i++) {
    const order = b.strategies['weight-health']({}, seats, opts)
    assertPermutation(order, 2)
    if (order[0] === 0) aFirstInB++
  }
  assert.ok(aFirstInB > 0, 'isolated instance must not inherit circuit state from another instance')
})

test('402 on official providerAccount isolates the exact account', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@acct@alice@example.com', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@example.com', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(
    row({ provider: 'sub', account: 'acct@alice@example.com', status: 402 }),
    opts
  )
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('own-account plain seat is matched from official providerAccount', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub', account: true, weight: 5 }),
    seat('sub', { key: 'sub@other@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'owner@x', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('providerKeyId maps multi-key seats case-insensitively and single-key plain seats', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000 }

  const multi = [
    seat('api', { key: 'api#KeyA', account: false, weight: 5 }),
    seat('api', { key: 'api#KeyB', account: false, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, multi, opts)
  mod.onUsage(row({ provider: 'api', keyId: 'keya', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, multi, opts), [1, 0])

  const single = [
    seat('solo', { key: 'solo', account: false, weight: 5 }),
    seat('other', { key: 'other', account: false, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, single, opts)
  mod.onUsage(row({ provider: 'solo', keyId: 'onlykey', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, single, opts), [1, 0])
})

test('same account name on different providers stays isolated', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000 }
  const seats = [
    seat('p1', { key: 'p1@shared@x', account: true, weight: 5 }),
    seat('p2', { key: 'p2@shared@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'p1', account: 'shared@x', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('gateway-rejected usage rows are ignored', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // Trip bob immediately, then let its circuit become eligible for the half-open probe.
  mod.onUsage(row({ provider: 'sub', account: 'bob@x', status: 401 }), opts)
  await sleep(70)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // bob chosen for probe
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // bob now waiting

  // A rejected 402 must not demote alice (otherwise alice moves to blockedCooling: [1, 0]).
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, rejected: true }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('empty 200 detection uses official output/reasoning fields', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // Reasoning-only output is a valid completion, not an empty 200.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, output: 0, reasoning: 50 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, output: 0, reasoning: 50 }), opts)
  const counts = firstCount(mod.strategies['weight-health'], seats, 100)
  assert.ok(counts[0] > 0, 'reasoning-only 200 must not trip the circuit')

  // Two truly empty 200 rows trip the circuit (circuitThreshold=2).
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, output: 0, reasoning: 0 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, output: 0, reasoning: 0 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('client-error statuses and short 499 cancellations are ignored; stalled 499 trips', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 60_000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 499, ms: 100, output: 0 }), opts)
  for (const status of [400, 404, 422]) {
    mod.onUsage(row({ provider: 'sub', account: 'alice@x', status }), opts)
  }
  let counts = firstCount(mod.strategies['weight-health'], seats, 100)
  assert.ok(counts[0] > 0, 'ignored statuses must not penalize or trip alice')

  // A long 499 with no output is a stalled request and counts as a failure.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 499, ms: 3000, output: 0 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('a healthy account success does not reset another account failure count', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 500 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'bob@x', status: 200, output: 10 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 500 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('duplicate auth failures for the same trip do not double the backoff', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const t0 = Date.now()
  // Still a single trip: cooldown 40ms elapsed, so alice is promoted as the probe.
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 50 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a probe is decided by any row started inside its window, however late it lands', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // A row started long before the window, and one started after the window closed, are other requests.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 10_000 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 400_000 }), opts)
  // Probe is still in flight: bob (active) is ordered before waiting alice.
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }

  // A request that started mid-window (one that broke through session affinity, say) is the probe's
  // own observation: its 200 closes the circuit even though it landed minutes later.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 25_000 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('402 exhaustion probe takes a row started inside its window, not stale or post-window ones', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 50, circuitCooldownMs: 60_000, circuitThreshold: 2 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402 }), opts)
  await sleep(80)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // Stale, post-window and other-seat rows leave the probe slot untouched.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 10_000 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 400_000 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'bob@x', status: 200 }), opts)
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }

  // A row that started inside the window restores the seat.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 20_000 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('failed probe re-benches the seat and extends cooldown', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 50, circuitCooldownMs: 60_000, circuitThreshold: 2 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402 }), opts)
  await sleep(80)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // Probe fails with a transient error: cooldown restarts from now.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 500 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  await sleep(80)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe again

  // Probe fails with 402: re-benched with a fresh cooldown window.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('when every seat is cooling, fail-open promotes the earliest-due seat', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 200, circuitCooldownMs: 60_000, circuitThreshold: 2 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  mod.onUsage(row({ provider: 'sub', account: 'bob@x', status: 402 }), opts)
  await sleep(30)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402 }), opts)
  // Bob's cooldown ends earlier, so bob (index 1) is promoted for the probe.
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
})

test('single-candidate usage rows are adopted onto the plain own-account seat', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 50, circuitCooldownMs: 60_000, circuitThreshold: 2 }
  const seats = [
    seat('solo', { key: 'solo', account: true, weight: 1e9 }),
    seat('other', { key: 'other', account: false, weight: 1 }),
  ]

  // Usage row arrives before the strategy ever saw the seats (canonical key).
  mod.onUsage(row({ provider: 'solo', account: 'me@x', status: 402 }), opts)
  // When the plain seat is finally observed, the canonical record is adopted.
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  await sleep(80)
  mod.onUsage(row({ provider: 'solo', account: 'me@x', status: 200 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('host quota eviction is authoritative and clears when credits return', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000 }
  const future = Date.now() + 3_600_000
  const exhausted = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9, known: true, used: 100, soon: [future] }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1, known: true, used: 10, soon: [future] }),
  ]
  mod.strategies['weight-health']({}, exhausted, opts)
  assert.deepEqual(mod.strategies['weight-health']({}, exhausted, opts), [1, 0])

  // A 200 usage row cannot override host-reported quota exhaustion.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, exhausted, opts), [1, 0])

  // Fresh quota below threshold restores the seat.
  const restored = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9, known: true, used: 40, soon: [future] }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1, known: true, used: 10, soon: [future] }),
  ]
  assert.deepEqual(mod.strategies['weight-health']({}, restored, opts), [0, 1])
})

test('resting seat with unknown quota is evicted; soon ordering picks earliest renewal', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 50 }
  const now = Date.now()
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9, known: false, resting: true }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1, known: true, used: 10 }),
  ]
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  // Usage 200 does not clear host resting state.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  await sleep(80)
  // Host-reported resting state is authoritative: it is not probed away by usage rows or time.
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  // Once the host reports the seat no longer resting, it is restored.
  const awake = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9, known: true, used: 5, resting: false }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1, known: true, used: 10 }),
  ]
  assert.deepEqual(mod.strategies['weight-health']({}, awake, opts), [0, 1])

  const quotaSeats = [
    seat('q', { key: 'q@alice@x', account: true, weight: 5, known: true, used: 100, soon: [now + 5000, now + 3_600_000] }),
    seat('q', { key: 'q@bob@x', account: true, weight: 5, known: true, used: 100, soon: [now + 5000] }),
  ]
  // Both blocked by host quota; bob's max renewal is earlier, so bob is promoted first.
  assert.deepEqual(mod.strategies['weight-health']({}, quotaSeats, opts), [1, 0])
})

test('EWMA TTFT speed weighting favors the faster seat', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 4000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  for (let i = 0; i < 4; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, ttftMs: 20_000, ms: 20_100 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'bob@x', status: 200, ttftMs: 500, ms: 600 }), opts)
  }
  let bobFirst = 0
  const samples = 1500
  for (let i = 0; i < samples; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    assertPermutation(order, 2)
    if (order[0] === 1) bobFirst++
  }
  assert.ok(bobFirst / samples > 0.65, `expected bob first >65%, got ${(bobFirst / samples).toFixed(3)}`)
})

test('duplicate reports of one failure never extend a re-opened circuit, whatever their reason', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 200, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // One attempt, reported twice with two different classifications.
  const t0 = Date.now()
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401, time: t0 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 500, time: t0 + 5 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  // The 200ms cooldown is counted once, from the trip: alice is probing, not benched twice as long.
  await sleep(230)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a failed half-open probe keeps the seat behind healthy seats', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe slot

  // The probe answered 502: the seat is benched again and never ordered ahead of a healthy seat.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 502 }), opts)
  for (let i = 0; i < 200; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
})

test('a stale failure row cannot decide the in-flight probe outcome', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const probeAt = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // A request that started long before the probe fails: it must not consume the probe slot.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 502, time: probeAt - 10_000 }), opts)
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }

  // The probe request's own 200 still closes the circuit.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: probeAt - 100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a first failure below the circuit threshold stays in the weighted pool', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 2, circuitCooldownMs: 60_000, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // One 502 is below circuitThreshold: alice is penalized but still a normal candidate.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 502 }), opts)
  let aliceFirst = 0
  for (let i = 0; i < 400; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    assertPermutation(order, 2)
    if (order[0] === 0) aliceFirst++
  }
  assert.ok(aliceFirst > 0, 'a below-threshold seat must not be forced to the front as a probe')
  assert.ok(aliceFirst < 400, 'a below-threshold seat must not always win the top slot')
})

test('a stale 402 during a circuit probe does not extend its cooldown', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const probeAt = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // An older request answers 402 while the circuit probe is in flight.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, time: probeAt - 10_000 }), opts)
  // The probe's own 200 must still be able to close the circuit.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: probeAt - 100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a failure started after the probe window closed cannot consume the probe', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const probeAt = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // A request started after the window closed is not the probe: the probe slot is still open.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 502, time: probeAt + 400_000 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: probeAt + 25_000 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('strategy always returns a valid permutation, including unknown seat shapes', async () => {
  const mod = await fresh()
  const strategy = mod.strategies['weight-health']
  assert.deepEqual(strategy({}, []), [])

  const seats = [
    {},
    { key: null },
    seat('p', { key: 'p#K', account: false, weight: 2 }),
    seat('p', { key: 'p#J', account: false, weight: 2 }),
    seat('q', { key: 'q', account: true, weight: 1 }),
  ]
  for (let i = 0; i < 200; i++) {
    assertPermutation(strategy({}, seats), seats.length)
  }
  assert.deepEqual(strategy({}, [seat('only', { key: 'only' })]), [0])
})

test('a failure started inside the probe window reopens the circuit with the doubled backoff', async () => {
  const mod = await fresh()
  const opts = { circuitThreshold: 1, circuitCooldownMs: 300, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(340)
  const probeAt = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started

  // The probe's own request stalls: the circuit reopens and trips 2 doubles 300ms to 600ms.
  mod.onUsage(
    row({ provider: 'sub', account: 'alice@x', status: 499, ms: 30_000, output: 0, time: probeAt - 100 }),
    opts
  )
  await sleep(400)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // still cooling
  await sleep(300)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe again
})

test('an empty probe window keeps the base cooldown instead of doubling the backoff', async () => {
  const mod = await fresh()
  const opts = {
    circuitThreshold: 1,
    circuitCooldownMs: 100,
    probeCooldownMs: 60_000,
    probeInflightMs: 30,
  }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(140)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started
  await sleep(60)
  // No row started inside the window: the seat was never tried, so the backoff does not grow.
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  await sleep(140)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // base cooldown, not 2x
})

test('a probe that answers 200 after its window closed still closes the circuit', async () => {
  const mod = await fresh()
  const opts = {
    circuitThreshold: 1,
    circuitCooldownMs: 40,
    probeCooldownMs: 60_000,
    probeInflightMs: 60,
  }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  const probeAt = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe started
  await sleep(90)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // window closed empty

  // The probe request answers 200 at last: it started inside the window, so it still counts.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: probeAt - 100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a late row of an expired probe cannot decide the next probe', async () => {
  const mod = await fresh()
  const opts = {
    circuitThreshold: 1,
    circuitCooldownMs: 2200,
    probeCooldownMs: 60_000,
    probeInflightMs: 40,
  }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(2260)
  const p1 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe 1 started
  await sleep(60)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // probe 1 expired empty
  await sleep(2260)
  const p2 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe 2 started

  // A row that started inside probe 1's window is not probe 2's answer.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: p1 + 5 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // probe 2 in flight

  // Probe 2's own row closes the circuit.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: p2 - 50 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('a probing seat is re-promoted to the front, throttled and capped per window', async () => {
  const mod = await fresh()
  const opts = {
    circuitThreshold: 1,
    circuitCooldownMs: 40,
    probeCooldownMs: 60_000,
    probeInflightMs: 60_000,
    probeRepromoteMs: 30,
    probeRepromoteMax: 2,
  }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 401 }), opts)
  await sleep(70)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // promotion 1: the probe
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // inside the throttle interval
  await sleep(45)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // promotion 2: the cap
  await sleep(45)
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // capped: waits it out
  }
})

test('a host-quota eviction is re-checked after balanceProbeMs instead of waiting out seat.soon', async () => {
  const mod = await fresh()
  const opts = { balanceProbeMs: 100, probeCooldownMs: 60_000 }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts) // evicted with a next check in 100ms
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
  await sleep(130)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // the balance probe
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // still host-blocked
})

test('a balance probe that still answers 402 backs off gently instead of pinning to seat.soon', async () => {
  const mod = await fresh()
  const opts = { balanceProbeMs: 100, probeCooldownMs: 60_000, probeInflightMs: 60_000 }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  await sleep(130)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // balance probe

  // The probe answers 402: the seat stays host-blocked and the next check doubles to 200ms.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, time: t0 - 50 }), opts)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
  await sleep(240)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe again (200ms)

  const t1 = Date.now()
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, time: t1 - 50 }), opts)
  await sleep(240)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // still cooling (400ms)
  await sleep(220)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // probe again (400ms)
})

test('an empty balance probe window re-arms at the same level and does not back off', async () => {
  const mod = await fresh()
  const opts = { balanceProbeMs: 100, probeCooldownMs: 60_000, probeInflightMs: 40 }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  await sleep(130)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // balance probe, 40ms window
  await sleep(70)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // window closed with no row
  await sleep(130)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // re-armed at 100ms, not 200ms
})

test('a host-quota eviction clears when the host stops resting the seat and has no reading', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000, balanceProbeMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9, resting: true }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // resting, quota unknown

  // The host stops resting it and still has no reading: the quota-sourced eviction must not hold.
  seats[0].resting = false
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('an error-sourced eviction is not cleared by an unknown host quota', async () => {
  const mod = await fresh()
  const opts = { probeCooldownMs: 60_000, balanceProbeMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@alice@x', account: true, weight: 1e9 }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // error-exhausted
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0]) // unknown quota does not clear it
})

test('a 402 that is not the balance probe does not push the balance ladder', async () => {
  const mod = await fresh()
  const opts = { balanceProbeMs: 100, probeCooldownMs: 60_000, probeInflightMs: 60_000 }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts) // evicted, next check in 100ms

  // A concurrent request (or an older in-flight one) reports 402 while the seat cools: no probe has
  // run yet, so the wait must stay at its base level.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, time: now + 5 }), opts)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
  await sleep(130)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // 100ms, not 200ms
})

test('a balance probe that answers 200 lets the seat serve while the host reading catches up', async () => {
  const mod = await fresh()
  const opts = {
    balanceProbeMs: 100,
    probePassGraceMs: 300,
    probeCooldownMs: 60_000,
    probeInflightMs: 60_000,
  }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  await sleep(130)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // balance probe
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 50 }), opts)

  // seat.used still says 100: the seat serves through the grace window instead of being evicted
  // again on the stale reading — and a real 200 it answers inside the grace does not end it either.
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  }
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 20 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  // Once the grace is over the stale reading benches it again.
  await sleep(330)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
})

test('a 402 during the balance grace ends it and benches the seat again', async () => {
  const mod = await fresh()
  const opts = {
    balanceProbeMs: 100,
    probePassGraceMs: 60_000,
    probeCooldownMs: 60_000,
    probeInflightMs: 60_000,
  }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  await sleep(130)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // balance probe
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 50 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // serving in grace

  // A real request fails the same way the host warned about: the grace is over.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 402, time: t0 + 5 }), opts)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])
  }
})

test('a 200 that started after the probe window does not end the balance grace', async () => {
  const mod = await fresh()
  const opts = {
    balanceProbeMs: 100,
    probePassGraceMs: 60_000,
    probeCooldownMs: 60_000,
    probeInflightMs: 60_000,
  }
  const now = Date.now()
  const seats = [
    seat('sub', {
      key: 'sub@alice@x',
      account: true,
      weight: 1e9,
      known: true,
      used: 100,
      soon: [now + 3 * 86_400_000],
    }),
    seat('sub', { key: 'sub@bob@x', account: true, weight: 1 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)
  await sleep(130)
  const t0 = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // balance probe
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 - 50 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1]) // serving in grace

  // A later 200 whose request started after the probe window must not clear the quota record: the
  // seat keeps serving through the grace instead of being evicted again on the stale reading.
  mod.onUsage(row({ provider: 'sub', account: 'alice@x', status: 200, time: t0 + 120_000 }), opts)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  }
})

test('EWMA decode TPS weighting favors faster decoders when TTFT is equal', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 1500, tpsBase: 100 }
  const seats = [
    seat('sub', { key: 'sub@slow@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@fast@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // Both have identical TTFT (1000ms); slow decodes at ~25 tok/s, fast at ~250 tok/s.
  for (let i = 0; i < 4; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'slow@x', status: 200, output: 100, ttftMs: 1000, ms: 5000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'fast@x', status: 200, output: 500, ttftMs: 1000, ms: 3000 }), opts)
  }

  let fastFirst = 0
  for (let i = 0; i < 300; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    assertPermutation(order, 2)
    if (order[0] === 1) fastFirst++
  }
  assert.ok(fastFirst >= 225, `expected fast seat to win >=75% of draws, got ${fastFirst}/300`)
})

test('decode TPS ignores short outputs, missing ttftMs, and ultra-short decode windows', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 1500, tpsBase: 100 }
  const seats = [
    seat('sub', { key: 'sub@a@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@b@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // Noisy samples on a: short output (10 tokens), missing real ttftMs (0), short decodeMs (100ms).
  // Equalize TTFT with a normal row on b first? Actually send matched ttftMs where applicable:
  for (let i = 0; i < 10; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 200, output: 10, ttftMs: 1000, ms: 10_000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 200, output: 500, ttftMs: 0, ms: 1000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 200, output: 500, ttftMs: 1000, ms: 1100 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'b@x', status: 200, output: 10, ttftMs: 1000, ms: 10_000 }), opts)
  }

  let aFirst = 0
  for (let i = 0; i < 200; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    if (order[0] === 0) aFirst++
  }
  // Neither seat got a valid TPS sample, so draws stay roughly balanced (~50/50).
  assert.ok(aFirst > 60 && aFirst < 140, `expected balanced draws without valid TPS samples, got ${aFirst}/200`)
})

test('tpsBase=0 disables decode TPS weighting and throughput guard', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 1500, tpsBase: 0 }
  const seats = [
    seat('sub', { key: 'sub@slow@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@fast@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  for (let i = 0; i < 4; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'slow@x', status: 200, output: 100, ttftMs: 1000, ms: 5000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'fast@x', status: 200, output: 500, ttftMs: 1000, ms: 3000 }), opts)
  }

  let fastFirst = 0
  for (let i = 0; i < 200; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    if (order[0] === 1) fastFirst++
  }
  assert.ok(fastFirst > 60 && fastFirst < 140, `expected balanced draws when tpsBase=0, got ${fastFirst}/200`)
})

test('reasoning-only tokens count toward decode TPS weighting', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 1500, tpsBase: 100 }
  const seats = [
    seat('sub', { key: 'sub@slow@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@reason@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  for (let i = 0; i < 4; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'slow@x', status: 200, output: 100, reasoning: 0, ttftMs: 1000, ms: 5000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'reason@x', status: 200, output: 0, reasoning: 500, ttftMs: 1000, ms: 3000 }), opts)
  }

  let reasonFirst = 0
  for (let i = 0; i < 300; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    if (order[0] === 1) reasonFirst++
  }
  assert.ok(reasonFirst >= 225, `expected fast reasoning seat to win >=75% of draws, got ${reasonFirst}/300`)
})

test('tpsBase null, empty string, or false fall back to default instead of disabling', async () => {
  for (const rawTpsBase of [null, '', false]) {
    const mod = await fresh()
    const opts = { ttftBaseMs: 1500, tpsBase: rawTpsBase }
    const seats = [
      seat('sub', { key: 'sub@slow@x', account: true, weight: 5 }),
      seat('sub', { key: 'sub@fast@x', account: true, weight: 5 }),
    ]
    mod.strategies['weight-health']({}, seats, opts)

    for (let i = 0; i < 4; i++) {
      mod.onUsage(row({ provider: 'sub', account: 'slow@x', status: 200, output: 100, ttftMs: 1000, ms: 5000 }), opts)
      mod.onUsage(row({ provider: 'sub', account: 'fast@x', status: 200, output: 500, ttftMs: 1000, ms: 3000 }), opts)
    }

    let fastFirst = 0
    for (let i = 0; i < 300; i++) {
      const order = mod.strategies['weight-health']({}, seats, opts)
      if (order[0] === 1) fastFirst++
    }
    assert.ok(
      fastFirst >= 225,
      `expected tpsBase=${JSON.stringify(rawTpsBase)} to keep default 100 and favor fast seat, got ${fastFirst}/300`
    )
  }
})

test('extreme decode TPS samples are clamped at MAX_SAMPLE_TPS (2000)', async () => {
  const mod = await fresh()
  const opts = { ttftBaseMs: 1500, tpsBase: 100 }
  const seats = [
    seat('sub', { key: 'sub@extreme@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@capped@x', account: true, weight: 5 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // extreme: 5000 / 0.35s = ~14285 tok/s raw; capped: 700 / 0.35s = exactly 2000 tok/s.
  mod.onUsage(row({ provider: 'sub', account: 'extreme@x', status: 200, output: 5000, ttftMs: 1000, ms: 1350 }), opts)
  mod.onUsage(row({ provider: 'sub', account: 'capped@x', status: 200, output: 700, ttftMs: 1000, ms: 1350 }), opts)

  // Decay both with identical 100 tok/s samples. If extreme was NOT clamped at 2000, its EWMA
  // stays far above 150 (maxed tpsFactor=1.5) while capped decays quickly and loses heavily.
  for (let i = 0; i < 8; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'extreme@x', status: 200, output: 100, ttftMs: 1000, ms: 2000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'capped@x', status: 200, output: 100, ttftMs: 1000, ms: 2000 }), opts)
  }

  let extremeFirst = 0
  for (let i = 0; i < 300; i++) {
    const order = mod.strategies['weight-health']({}, seats, opts)
    if (order[0] === 0) extremeFirst++
  }
  // Exact clamp parity yields ~50/50 draws.
  assert.ok(extremeFirst > 110 && extremeFirst < 190, `expected clamped extreme sample to match 2000 tok/s decay, got ${extremeFirst}/300`)
})

test('orderMode=account returns the healthy tier in configured account order', async () => {
  const mod = await fresh()
  const opts = { orderMode: 'account', ttftBaseMs: 4000, tpsBase: 100, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@a@x', account: true, weight: 1 }),
    seat('sub', { key: 'sub@b@x', account: true, weight: 50 }),
    seat('sub', { key: 'sub@c@x', account: true, weight: 1000 }),
  ]
  mod.strategies['weight-health']({}, seats, opts)

  // Skew everything the weighted mode uses: a is slow and penalized, c is fast and heavy.
  for (let i = 0; i < 6; i++) {
    mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 200, output: 100, ttftMs: 3000, ms: 6000 }), opts)
    mod.onUsage(row({ provider: 'sub', account: 'c@x', status: 200, output: 800, ttftMs: 200, ms: 700 }), opts)
  }

  for (let i = 0; i < 100; i++) {
    assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1, 2])
  }
})

test('orderMode=account skips a demoted first account and restores it after recovery', async () => {
  const mod = await fresh()
  const opts = { orderMode: 'account', circuitThreshold: 1, circuitCooldownMs: 40, probeCooldownMs: 60_000 }
  const seats = [
    seat('sub', { key: 'sub@a@x', account: true, weight: 5 }),
    seat('sub', { key: 'sub@b@x', account: true, weight: 5 }),
  ]
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])

  // A 401 trips the first account's breaker: the second account takes over deterministically.
  mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 401 }), opts)
  for (let i = 0; i < 20; i++) assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [1, 0])

  // Once the cooldown elapses, the first account gets the single half-open probe slot at the front.
  await sleep(70)
  assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  const probeAt = Date.now()

  // The probe answered 200: the first account is back at the front for good.
  mod.onUsage(row({ provider: 'sub', account: 'a@x', status: 200, time: probeAt - 100 }), opts)
  for (let i = 0; i < 50; i++) assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
})

test('orderMode=account keeps host-quota demotion authoritative and restores the earlier account', async () => {
  const mod = await fresh()
  const opts = { orderMode: 'account', probeCooldownMs: 60_000 }
  const future = Date.now() + 3_600_000
  const exhausted = [
    seat('sub', { key: 'sub@a@x', account: true, weight: 1e9, known: true, used: 100, soon: [future] }),
    seat('sub', { key: 'sub@b@x', account: true, weight: 1, known: true, used: 10, soon: [future] }),
  ]
  for (let i = 0; i < 20; i++) assert.deepEqual(mod.strategies['weight-health']({}, exhausted, opts), [1, 0])

  const restored = [
    seat('sub', { key: 'sub@a@x', account: true, weight: 1e9, known: true, used: 40, soon: [future] }),
    seat('sub', { key: 'sub@b@x', account: true, weight: 1, known: true, used: 10, soon: [future] }),
  ]
  for (let i = 0; i < 20; i++) assert.deepEqual(mod.strategies['weight-health']({}, restored, opts), [0, 1])
})

test('orderMode is case-insensitive and falls back to weighted for any other value', async () => {
  for (const raw of ['account', 'ACCOUNT', ' Account ']) {
    const mod = await fresh()
    const opts = { orderMode: raw, probeCooldownMs: 60_000 }
    const seats = [
      seat('sub', { key: 'sub@a@x', account: true, weight: 1 }),
      seat('sub', { key: 'sub@b@x', account: true, weight: 1000 }),
    ]
    for (let i = 0; i < 20; i++) assert.deepEqual(mod.strategies['weight-health']({}, seats, opts), [0, 1])
  }

  for (const raw of ['', '   ', 'random', null, undefined, true, 1, {}]) {
    const mod = await fresh()
    const opts = { orderMode: raw, probeCooldownMs: 60_000 }
    const seats = [
      seat('sub', { key: 'sub@a@x', account: true, weight: 1 }),
      seat('sub', { key: 'sub@b@x', account: true, weight: 1000 }),
    ]
    mod.strategies['weight-health']({}, seats, opts)
    let bFirst = 0
    for (let i = 0; i < 200; i++) {
      const order = mod.strategies['weight-health']({}, seats, opts)
      assertPermutation(order, 2)
      if (order[0] === 1) bFirst++
    }
    // Weight 1000 vs 1: the weighted mode lets b lead almost every draw, account order never would.
    assert.ok(bFirst > 150, `orderMode=${JSON.stringify(raw)} must stay weighted, got bFirst=${bFirst}/200`)
  }
})
