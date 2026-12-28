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

// Control wall time independently of the request start time carried in each usage row.
async function scenario(t, overrides = {}, seats = [seat('p'), seat('backup')]) {
  let now = Date.UTC(2026, 0, 1)
  t.mock.method(Date, 'now', () => now)
  const mod = await fresh()
  const options = { orderMode: 'account', circuitCooldownMs: 5000, probeCooldownMs: 10000,
    balanceProbeMs: 3000, probeInflightMs: 4000, ...overrides }
  return {
    seats, options,
    tick(ms) { now += ms },
    order(pool = 'chat', candidates = seats) {
      const result = mod.strategies['weight-health'](pool, candidates, options)
      assertPermutation(result, candidates.length)
      return result
    },
    usage(status, extra) { mod.onUsage(row({ provider: 'p', status, ...extra }), options) },
  }
}

for (const account of [true, false]) {
  test('early usage respects all explicit seats in the first batch: ' + (account ? 'account' : 'key'), async t => {
    const named = seat(account ? 'p@Other' : 'p#Other', { account })
    const s = await scenario(t, {}, [seat('p', { account }), named, seat('backup')])
    s.usage(402, account ? { account: 'other' } : { keyId: 'other' })
    assert.deepEqual(s.order(), [0, 2, 1])
    assert.deepEqual(s.order('reversed', [...s.seats].reverse()), [0, 2, 1])
  })
}

test('a repeated healthy quota poll cannot erase a 402, but a refill can', async t => {
  const s = await scenario(t)
  Object.assign(s.seats[0], { known: true, used: 30 })
  s.order()
  s.usage(402)
  for (const used of [30, 30, 32]) {
    s.seats[0].used = used
    assert.deepEqual(s.order(), [1, 0])
  }
  s.seats[0].used = 5
  assert.deepEqual(s.order(), [0, 1])
})

test('balance grace cannot override a new auth trip or bypass its cooldown', async t => {
  const s = await scenario(t)
  s.seats[0].resting = true
  assert.deepEqual(s.order(), [1, 0])
  s.tick(3000)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200)
  s.tick(100)
  s.usage(401)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(5000)
  assert.deepEqual(s.order(), [0, 1])
  assert.deepEqual(s.order(), [1, 0])
  s.usage(200)
  assert.deepEqual(s.order(), [0, 1])
})

for (const cause of ['circuit', 'quota', 'error']) {
  test('late 200 cannot reverse a failed ' + cause + ' probe', async t => {
    const s = await scenario(t)
    if (cause === 'quota') s.seats[0].resting = true
    else s.usage(cause === 'error' ? 402 : 401)
    assert.deepEqual(s.order(), [1, 0])
    s.tick(10000)
    assert.deepEqual(s.order(), [0, 1])
    const started = Date.now()
    s.tick(100)
    s.usage(500)
    assert.deepEqual(s.order(), [1, 0])
    s.tick(100)
    s.usage(200, { time: started })
    assert.deepEqual(s.order(), [1, 0])
  })

  test('late 200 still restores an empty timed-out ' + cause + ' probe', async t => {
    const s = await scenario(t)
    if (cause === 'quota') s.seats[0].resting = true
    else s.usage(cause === 'error' ? 402 : 401)
    assert.deepEqual(s.order(), [1, 0])
    s.tick(10000)
    assert.deepEqual(s.order(), [0, 1])
    const started = Date.now()
    s.tick(4001)
    assert.deepEqual(s.order(), [1, 0])
    s.usage(200, { time: started })
    assert.deepEqual(s.order(), [0, 1])
  })
}

test('stable account recovery waits for a quiet interval but never delays failover', async t => {
  const s = await scenario(t, { accountRecovery: 'stable', recoverySec: 20 })
  s.usage(401)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(5000)
  assert.deepEqual(s.order(), [0, 1]) // real probe still gets a turn
  s.usage(200)
  s.tick(19000)
  assert.deepEqual(s.order(), [1, 0])
  s.usage(500) // below threshold, restart observation
  s.tick(19999)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(1)
  assert.deepEqual(s.order(), [0, 1])
  s.seats[0].resting = true
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].resting = false
  assert.deepEqual(s.order(), [1, 0])
  s.usage(403, { provider: 'backup' })
  assert.deepEqual(s.order(), [0, 1])
})

test('sticky recovery remembers the healthy fallback per pool and releases it on demotion', async t => {
  const s = await scenario(t, { accountRecovery: 'sticky' })
  s.seats[0].resting = true
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].resting = false
  s.tick(600000)
  assert.deepEqual(s.order(), [1, 0])
  assert.deepEqual(s.order('other'), [0, 1])
  s.seats[1].resting = true
  assert.deepEqual(s.order(), [0, 1])
  s.seats[1].resting = false
  assert.deepEqual(s.order(), [0, 1])
})

test('idle circuits and exhausted seats expire independently of traffic elsewhere', async t => {
  const s = await scenario(t, { probeCooldownMin: 60, probeCooldownMs: 3600000 })
  s.usage(402)
  s.usage(401, { provider: 'q' })
  for (let minute = 1; minute <= 1440; minute++) {
    s.tick(60000)
    s.order('busy', [seat('x'), seat('y')])
    if (minute === 35) assert.deepEqual(s.order(), [1, 0]) // still cooling
  }
  const seats = [seat('backup'), seat('p'), seat('q')]
  assert.deepEqual(s.order('chat', seats), [0, 1, 2]) // no probe promotion
  assert.deepEqual(s.order('chat', seats), [0, 1, 2])
})

function seededDraws(t) {
  let seed
  t.mock.method(Math, 'random', () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  })
  return s => {
    seed = 12345
    let first = 0
    for (let i = 0; i < 1200; i++) if (s.order()[0] === 0) first++
    return first / 1200
  }
}

test('adaptive profiles learn gradually and change the speed versus reliability tradeoff', async t => {
  const share = seededDraws(t)
  const s = await scenario(t, { orderMode: ' Adaptive ', adaptiveProfile: 'fast' })
  const observe = () => {
    s.usage(200, { ttftMs: 1000, output: 200, ms: 2000 })
    s.usage(200, { provider: 'backup', ttftMs: 4000, output: 200, ms: 8000 })
  }
  assert.ok(Math.abs(share(s) - 0.5) < 0.05)
  observe()
  const first = share(s)
  for (let i = 0; i < 8; i++) observe()
  const fast = share(s)
  assert.ok(first > 0.5 && first < fast - 0.1)
  s.options.adaptiveProfile = 'balanced'
  const balanced = share(s)
  s.options.adaptiveProfile = 'stable'
  const stable = share(s)
  assert.ok(fast > balanced && balanced > stable && stable > 0.5)
  s.usage(500)
  const afterFault = share(s)
  s.options.adaptiveProfile = 'fast'
  assert.ok(afterFault < share(s))
  s.usage(500)
  assert.equal(share(s), 0)
})

test('adaptive respects weights, disabled TPS, and stale samples under continuous routing', async t => {
  const share = seededDraws(t)
  const s = await scenario(t, { orderMode: 'adaptive', tpsBase: 0 })
  s.seats[1].weight = 3
  for (let i = 0; i < 6; i++) {
    s.usage(200, { ttftMs: 1000, output: 100, ms: 1500 })
    s.usage(200, { provider: 'backup', ttftMs: 1000, output: 100, ms: 5000 })
  }
  const baseline = share(s)
  assert.ok(Math.abs(baseline - 0.25) < 0.05)
  s.options.tpsBase = 100
  assert.ok(share(s) > baseline + 0.1)
  for (let minute = 1; minute <= 31; minute++) {
    s.tick(60000)
    s.order()
  }
  assert.equal(share(s), baseline)
})

test('adaptive ramps a recovered seat back up and keeps unknown shapes in the permutation', async t => {
  const share = seededDraws(t)
  const s = await scenario(t, { orderMode: 'adaptive', recoverySec: 60 })
  s.seats[0].resting = true
  assert.equal(share(s), 0)
  s.seats[0].resting = false
  const initial = share(s)
  s.tick(30000)
  const halfway = share(s)
  s.tick(30000)
  const full = share(s)
  assert.ok(initial > 0 && initial < halfway && halfway < full)
  assert.ok(Math.abs(full - 0.5) < 0.05)
  s.order('mixed', [null, {}, ...s.seats])
})

for (const cause of ['circuit', 'quota', 'error']) {
  test('first late failure consumes an expired ' + cause + ' probe', async t => {
    const s = await scenario(t)
    if (cause === 'quota') s.seats[0].resting = true
    else s.usage(cause === 'error' ? 402 : 401)
    assert.deepEqual(s.order(), [1, 0])
    s.tick(10000)
    assert.deepEqual(s.order(), [0, 1])
    const started = Date.now()
    s.tick(4001)
    assert.deepEqual(s.order(), [1, 0])
    s.usage(500, { time: started + 100 })
    s.usage(200, { time: started })
    assert.deepEqual(s.order(), [1, 0])
  })
}

test('host quota cannot promote a probe while auth is cooling', async t => {
  const s = await scenario(t)
  s.seats[0].resting = true
  s.usage(401)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(3000)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(2000)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200)
  assert.deepEqual(s.order(), [0, 1])
})

test('a duplicate 402 during cooldown does not postpone the next probe', async t => {
  const s = await scenario(t)
  const started = Date.now()
  s.usage(402)
  s.tick(9000)
  s.usage(402, { time: started })
  s.tick(1000)
  assert.deepEqual(s.order(), [0, 1])
})

test('a 402 before the first quota reading is isolated from stale polls and temporary resting', async t => {
  const s = await scenario(t)
  s.usage(402)
  Object.assign(s.seats[0], { known: true, used: 30 })
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].resting = true
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].resting = false
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 10
  assert.deepEqual(s.order(), [0, 1])
})

test('another success during balance grace never extends the original deadline', async t => {
  const s = await scenario(t, { probePassGraceMs: 1000 })
  s.seats[0].resting = true
  s.order()
  s.tick(3000)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200)
  s.tick(900)
  s.usage(200)
  assert.deepEqual(s.order(), [0, 1])
  s.tick(100)
  assert.deepEqual(s.order(), [1, 0])
})

test('a 402 received during a host block survives the host lifting it without a refill', async t => {
  const s = await scenario(t)
  Object.assign(s.seats[0], { resting: true, known: true, used: 30 })
  assert.deepEqual(s.order(), [1, 0])
  s.usage(402)
  s.seats[0].resting = false
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 15
  assert.deepEqual(s.order(), [0, 1])
})

test('a failed balance probe retains its 402 after the quota reading disappears', async t => {
  const s = await scenario(t)
  Object.assign(s.seats[0], { known: true, used: 100 })
  assert.deepEqual(s.order(), [1, 0])
  s.tick(3000)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(402)
  s.seats[0].known = false
  assert.deepEqual(s.order(), [1, 0])
  s.tick(10000)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200)
  assert.deepEqual(s.order(), [0, 1])
})

for (const status of [401, 402]) {
  test('a request started during cooldown cannot bypass the next probe after ' + status, async t => {
    const s = await scenario(t)
    s.usage(status)
    assert.deepEqual(s.order(), [1, 0])
    s.tick(500)
    const started = Date.now()
    s.tick(10000)
    s.usage(200, { time: started })
    // One promotion, then wait behind the healthy account until the probe answers.
    assert.deepEqual(s.order(), [0, 1])
    assert.deepEqual(s.order(), [1, 0])
    s.usage(200)
    assert.deepEqual(s.order(), [0, 1])
  })
}

test('a delayed older success does not reset a newer failure below threshold', async t => {
  const s = await scenario(t)
  const started = Date.now()
  s.tick(100)
  s.usage(500)
  s.usage(200, { time: started })
  s.usage(500)
  assert.deepEqual(s.order(), [1, 0])
})

test('an all-cooling fallback can close a circuit with its own successful reply', async t => {
  const s = await scenario(t)
  s.usage(401)
  s.tick(100)
  s.usage(401, { provider: 'backup' })
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200)
  assert.deepEqual(s.order('other', [s.seats[0], seat('healthy')]), [0, 1])
})

test('adaptive throughput counts reasoning already included in output only once', async t => {
  const share = seededDraws(t)
  const s = await scenario(t, { orderMode: 'adaptive', adaptiveProfile: 'fast' })
  const baseline = share(s)
  const sample = { ttftMs: 500, ms: 1500, output: 100 }
  for (let i = 0; i < 6; i++) {
    s.usage(200, { ...sample, reasoning: 80 })
    s.usage(200, { ...sample, provider: 'backup' })
  }
  assert.equal(share(s), baseline)
})

test('a short cooldown never lets a timed-out probe answer the next window', async t => {
  const s = await scenario(t, { circuitCooldownMs: 500, probeInflightMs: 500 })
  s.usage(401)
  s.tick(500)
  assert.deepEqual(s.order(), [0, 1])
  const first = Date.now()
  s.tick(501)
  assert.deepEqual(s.order(), [1, 0])
  s.tick(500)
  assert.deepEqual(s.order(), [0, 1])
  s.usage(200, { time: first })
  assert.deepEqual(s.order(), [1, 0])
  s.usage(200)
  assert.deepEqual(s.order(), [0, 1])
})

test('disabling circuits takes effect on the next route and leaves quota enforcement active', async t => {
  const s = await scenario(t)
  s.usage(401)
  assert.deepEqual(s.order(), [1, 0])
  s.options.circuitThreshold = 0
  assert.deepEqual(s.order(), [0, 1])
  s.usage(402)
  assert.deepEqual(s.order(), [1, 0])
})

test('a stale success cannot boost adaptive speed or reduce a newer penalty', async t => {
  const share = seededDraws(t)
  const s = await scenario(t, { orderMode: 'adaptive' })
  const started = Date.now()
  s.tick(100)
  s.usage(500)
  const reduced = share(s)
  s.usage(200, { time: started, output: 500, ttftMs: 100, ms: 600 })
  assert.equal(share(s), reduced)
})

for (const [label, opts] of [
  ['default cooldown', { probeCooldownMs: 60_000 }],
  ['short cooldown', { circuitCooldownMs: 500, probeCooldownMs: 60_000 }],
]) {
  test('late 200 from a failed fallback probe cannot close the next round (' + label + ')', async t => {
    const s = await scenario(t, opts)
    const c = seat('healthy')
    s.usage(401)
    s.usage(402, { provider: 'backup' })
    assert.deepEqual(s.order(), [0, 1]) // round 1 fallback probe on p
    const earlier = Date.now()
    s.tick(50)
    s.usage(500) // round 1 fails
    assert.deepEqual(s.order(), [0, 1]) // round 2 fallback probe on p
    s.usage(200, { time: earlier }) // late 200 from round 1 before the 500
    assert.deepEqual(s.order('check', [s.seats[0], c]), [1, 0])
    s.usage(200) // round 2's own success closes the circuit
    assert.deepEqual(s.order('check', [s.seats[0], c]), [0, 1])
  })
}

test('a 402 keeps its first valid host quota reading even when that reading blocks the seat', async t => {
  const s = await scenario(t)
  s.usage(402)
  Object.assign(s.seats[0], { known: true, used: 100 })
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 5
  assert.deepEqual(s.order(), [0, 1])
})

test('a host quota block after a 402 preserves an earlier below-threshold baseline', async t => {
  const s = await scenario(t)
  s.usage(402)
  Object.assign(s.seats[0], { known: true, used: 30 })
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 100
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 30
  assert.deepEqual(s.order(), [1, 0])
  s.seats[0].used = 29
  assert.deepEqual(s.order(), [0, 1])
})

test('losing host quota after a failed balance probe retains the probe boundary', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a', { known: true, used: 100 })
  const b = seat('b')
  const c = seat('c')
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [1, 0])
  t.mock.timers.tick(15 * 60_000)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // round 1 balance probe
  t.mock.timers.tick(100)
  mod.onUsage(row({ provider: 'a', status: 402, time: started + 10 }), opts) // round 1 fails
  t.mock.timers.tick(10)
  a.known = false // host loses quota reading; pendingError takes over
  mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
  t.mock.timers.tick(10)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // round 2 fallback probe
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(10)
  mod.onUsage(row({ provider: 'a', status: 200, time: started }), opts) // late 200 from round 1
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  mod.onUsage(row({ provider: 'a', status: 200, time: Date.now() }), opts) // round 2 succeeds
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
})

for (const [label, block, unBlock] of [
  ['resting', s => { s.resting = true }, s => { s.resting = false }],
  ['quota-100', s => { s.known = true; s.used = 100 }, s => { s.known = false }],
]) {
  test('402 during paused 402 fallback probe rejects late 200 (' + label + ')', async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // fallback probe on a
    t.mock.timers.tick(500)
    block(a)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(500)
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts) // probe fails while paused
    t.mock.timers.tick(400)
    unBlock(a)
    t.mock.timers.tick(100)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(100)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts) // late 200 from T
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(500)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  })

  test('402 during paused 60m 402 probe rejects late 200 in next round (' + label + ')', async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    t.mock.timers.tick(60 * 60_000)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // 60m probe on a
    t.mock.timers.tick(500)
    block(a)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(500)
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts) // probe fails while paused
    t.mock.timers.tick(400)
    unBlock(a)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    t.mock.timers.tick(50)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // round 2 fallback on a
    t.mock.timers.tick(150)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts) // late 200 from round 1
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: Date.now() }), opts) // round 2 succeeds
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  })
}

test('500 during paused 402 probe closes the inner window and rejects late 200', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a')
  const b = seat('b')
  const c = seat('c')
  mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
  mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
  t.mock.timers.tick(500)
  a.resting = true
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(500)
  mod.onUsage(row({ provider: 'a', status: 500, time: started + 200 }), opts)
  t.mock.timers.tick(400)
  a.resting = false
  t.mock.timers.tick(100)
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
})

for (const [label, block, unBlock] of [
  ['resting', (s, soon) => { s.resting = true; s.soon = [soon] }, s => { s.resting = false; s.soon = [] }],
  ['quota-100', (s, soon) => { s.known = true; s.used = 100; s.soon = [soon] }, s => { s.known = false; s.soon = [] }],
]) {
  for (const status of [402, 500]) {
    test('soon-triggered outer quota probe still settles inner 402 probe failure (' + label + ', ' + status + ')', async t => {
      const now = Date.parse('2026-06-01T12:00:00Z')
      t.mock.timers.enable({ apis: ['Date'], now })
      const mod = await fresh()
      const opts = { orderMode: 'account' }
      const a = seat('a')
      const b = seat('b')
      const c = seat('c')
      mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
      mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
      const started = Date.now()
      assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1]) // round 1 inner fallback probe
      t.mock.timers.tick(500)
      block(a, started + 5000)
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
      t.mock.timers.tick(4600) // T+5100: outer quota probe starts via soon
      const outerStarted = Date.now()
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
      t.mock.timers.tick(400) // T+5500: inner probe fails while outer probe is live
      mod.onUsage(row({ provider: 'a', status, time: started + 200 }), opts)
      t.mock.timers.tick(400) // T+5900: host lifts pause without outer reply
      unBlock(a)
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
      t.mock.timers.tick(100) // T+6000: late 200 from T must be ignored
      mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
      t.mock.timers.tick(500)
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])

      // Verify the outer quota probe itself is not marked failed by the inner 402/500:
      // its own 200 still restores a seat while the host block is active.
      const mod2 = await fresh()
      const a2 = seat('a')
      const b2 = seat('b')
      const c2 = seat('c')
      mod2.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
      mod2.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
      const t0 = Date.now()
      assert.deepEqual(mod2.strategies['weight-health']({}, [a2, b2], opts), [0, 1])
      t.mock.timers.tick(500)
      block(a2, t0 + 5000)
      assert.deepEqual(mod2.strategies['weight-health']({}, [a2, c2], opts), [1, 0])
      t.mock.timers.tick(4600)
      const tOuter = Date.now()
      assert.deepEqual(mod2.strategies['weight-health']({}, [a2, c2], opts), [0, 1])
      t.mock.timers.tick(400)
      mod2.onUsage(row({ provider: 'a', status, time: t0 + 200 }), opts)
      t.mock.timers.tick(100)
      mod2.onUsage(row({ provider: 'a', status: 200, output: 10, time: tOuter }), opts)
      assert.deepEqual(mod2.strategies['weight-health']({}, [a2, c2], opts), [0, 1])
      assert.ok(outerStarted > started)
    })
  }
}

for (const trigger of ['fallback', '60m']) {
  for (const [label, block, unBlock] of [
    ['resting', (s, soon) => { s.resting = true; s.soon = [soon] }, s => { s.resting = false; s.soon = [] }],
    ['quota-100', (s, soon) => { s.known = true; s.used = 100; s.soon = [soon] }, s => { s.known = false; s.soon = [] }],
  ]) {
    for (const status of [402, 500]) {
      for (const outerOffset of [5100, 5700]) {
        test(`outer quota probe 200 survives lifted host block (${trigger}, ${label}, ${status}, T+${outerOffset})`, async t => {
          const now = Date.parse('2026-06-01T12:00:00Z')
          t.mock.timers.enable({ apis: ['Date'], now })
          const mod = await fresh()
          const opts = { orderMode: 'account' }
          const a = seat('a')
          const b = seat('b')
          const c = seat('c')
          mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
          if (trigger === 'fallback') {
            mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
          } else {
            t.mock.timers.tick(60 * 60_000)
          }
          const started = Date.now()
          assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
          t.mock.timers.tick(500)
          block(a, started + 5000)
          assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
          t.mock.timers.tick(4600) // T+5100: outer quota probe starts via soon
          assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
          t.mock.timers.tick(400) // T+5500: inner probe fails while outer probe is live
          mod.onUsage(row({ provider: 'a', status, time: started + 200 }), opts)
          t.mock.timers.tick(400) // T+5900: lift pause and route before outer 200 arrives
          unBlock(a)
          assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
          t.mock.timers.tick(50) // T+5950: stale inner 200 from T stays rejected
          mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
          assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
          t.mock.timers.tick(50) // T+6000: outer probe's own 200 restores A
          mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + outerOffset }), opts)
          assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
        })
      }
    }
  }
}

test('preserved outer probe does not repromote during cooldown or accept arbitrary cooldown 200', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a')
  const b = seat('b')
  const c = seat('c')
  mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
  mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
  t.mock.timers.tick(500)
  a.resting = true
  a.soon = [started + 5000]
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(4600) // T+5100
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  t.mock.timers.tick(400) // T+5500
  mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
  t.mock.timers.tick(400) // T+5900
  a.resting = false
  a.soon = []
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  // Past PROBE_REPROMOTE_MS (15s): must stay cooling, not repromote while pendingError.until is active.
  t.mock.timers.tick(20_000) // T+25900
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  // Arbitrary 200 from before the outer probe window stays rejected.
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 500 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  // Outer probe's own 200 still restores A.
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
})

for (const circuitTimeOffset of [500, 5950]) {
  test(`preserved outer probe 200 does not bypass an independent open circuit (401 at T+${circuitTimeOffset})`, async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
    t.mock.timers.tick(500)
    a.resting = true
    a.soon = [started + 5000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4600) // T+5100
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(400) // T+5500
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
    t.mock.timers.tick(400) // T+5900
    a.resting = false
    a.soon = []
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(50) // T+5950: independent 401 trips circuit
    mod.onUsage(row({ provider: 'a', status: 401, time: started + circuitTimeOffset }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(50) // T+6000: outer 200 must not clear the open circuit
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5100 }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  })
}

test('outer probe window survives host re-block flicker before outer 200 arrives', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a')
  const b = seat('b')
  const c = seat('c')
  mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
  mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
  t.mock.timers.tick(500)
  a.resting = true
  a.soon = [started + 5000]
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(4600) // T+5100
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  t.mock.timers.tick(400) // T+5500
  mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
  t.mock.timers.tick(400) // T+5900: lift block
  a.resting = false
  a.soon = []
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(50) // T+5950: re-block before outer 200 arrives
  a.resting = true
  a.soon = [started + 20_000]
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(50) // T+6000: old T 200 rejected, outer 200 restores
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
})

test('expired-but-undecided outer probe window survives lift and still accepts late outer 200', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a')
  const b = seat('b')
  const c = seat('c')
  mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
  mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
  t.mock.timers.tick(500)
  a.resting = true
  a.soon = [started + 5000]
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(4600) // T+5100: outer probe starts
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  t.mock.timers.tick(400) // T+5500: inner failure settles pendingError
  mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
  t.mock.timers.tick(300_000) // T+305500: outer probe window times out empty
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  a.resting = false
  a.soon = []
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
})

test('when pendingError cooldown already elapsed before lift, live outer probe stays active without duplicate start', async t => {
  const now = Date.parse('2026-06-01T12:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now })
  const mod = await fresh()
  const opts = { orderMode: 'account' }
  const a = seat('a')
  const b = seat('b')
  const c = seat('c')
  mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
  t.mock.timers.tick(60 * 60_000)
  const started = Date.now()
  assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
  t.mock.timers.tick(500)
  a.resting = true
  a.soon = [started + 5000]
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(4600) // T+5100: outer probe starts
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  t.mock.timers.tick(800) // T+5900: lift block with no inner failure; pending.until already elapsed
  a.resting = false
  a.soon = []
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  t.mock.timers.tick(100) // T+6000: old T 200 rejected, outer 200 restores A
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
  mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5100 }), opts)
  assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
})

for (const replyOffset of [20_000, 5100]) {
  test(`re-block flicker with soon inside live outer window still accepts probe 200 (T+${replyOffset})`, async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
    t.mock.timers.tick(500)
    a.resting = true
    a.soon = [started + 5000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4600) // T+5100: outer probe starts
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(400) // T+5500: inner failure settles pendingError
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
    t.mock.timers.tick(400) // T+5900: lift block -> passive carried outer window
    a.resting = false
    a.soon = []
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(50) // T+5950: re-block with soon inside live window (T+20000 < T+305100)
    a.resting = true
    a.soon = [started + 20_000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(14_050) // T+20000: new balance probe starts without pushing probeFrom past now
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(100) // T+20100: stale T/T+200 rejected; probe reply restores A
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 200 }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + replyOffset }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
  })
}

for (const replyOffset of [10_000, 5100]) {
  test(`fail-open while cooling with passive outer window still accepts probe 200 (T+${replyOffset})`, async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    const d = seat('d')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
    t.mock.timers.tick(500)
    a.resting = true
    a.soon = [started + 5000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4600) // T+5100: outer probe starts
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(400) // T+5500: inner failure settles pendingError
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
    t.mock.timers.tick(400) // T+5900: lift block -> passive carried outer window
    a.resting = false
    a.soon = []
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4100) // T+10000: c gets 402, fail-open picks a
    mod.onUsage(row({ provider: 'c', status: 402, time: Date.now() }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(100) // T+10100: stale T/T+200 rejected; probe reply restores A
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 200 }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, d], opts), [1, 0])
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + replyOffset }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, d], opts), [0, 1])
  })
}

for (const status of [402, 500]) {
  test(`outer probe ${status} failure after lift preserves probeAfter and rejects T+200 and T+5900`, async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
    t.mock.timers.tick(500)
    a.resting = true
    a.soon = [started + 5000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4600) // T+5100: outer probe starts
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(400) // T+5500: inner failure settles pendingError
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
    t.mock.timers.tick(400) // T+5900: lift block -> passive carried outer window
    a.resting = false
    a.soon = []
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(50) // T+5950: outer probe fails with 402/500
    mod.onUsage(row({ provider: 'a', status, time: started + 5100 }), opts)
    t.mock.timers.tick(50) // T+6000: c gets 402 after a; fail-open starts next round on a
    mod.onUsage(row({ provider: 'c', status: 402, time: Date.now() }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 200 }), opts)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 5900 }), opts)
    const d = seat('d')
    assert.deepEqual(mod.strategies['weight-health']({}, [a, d], opts), [1, 0])
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: Date.now() }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, d], opts), [0, 1])
  })
}

for (const outcome of [200, 402]) {
  test(`re-probe at exact outer probeUntil boundary accepts time=now ${outcome} and rejects stale T/T+200`, async t => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const mod = await fresh()
    const opts = { orderMode: 'account' }
    const a = seat('a')
    const b = seat('b')
    const c = seat('c')
    mod.onUsage(row({ provider: 'a', status: 402, time: Date.now() }), opts)
    mod.onUsage(row({ provider: 'b', status: 402, time: Date.now() }), opts)
    const started = Date.now()
    assert.deepEqual(mod.strategies['weight-health']({}, [a, b], opts), [0, 1])
    t.mock.timers.tick(500)
    a.resting = true
    a.soon = [started + 5000]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(4600) // T+5100: outer probe starts (probeUntil = T+305100)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    t.mock.timers.tick(400) // T+5500: inner failure settles pendingError
    mod.onUsage(row({ provider: 'a', status: 402, time: started + 200 }), opts)
    t.mock.timers.tick(400) // T+5900: lift block -> passive carried outer window
    a.resting = false
    a.soon = []
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(50) // T+5950: re-block with soon exactly at probeUntil (T+305100)
    a.resting = true
    a.soon = [started + 305_100]
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    t.mock.timers.tick(299_150) // T+305100: exact boundary now === probeUntil
    const boundary = Date.now()
    assert.equal(boundary, started + 305_100)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    // Stale T / T+200 replies remain rejected.
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started }), opts)
    mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: started + 200 }), opts)
    assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    // Probe reply at exact time=now is accepted instead of dropped.
    mod.onUsage(row({ provider: 'a', status: outcome, output: outcome === 200 ? 10 : 0, time: boundary }), opts)
    if (outcome === 200) {
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [0, 1])
    } else {
      // Window is closed by the accepted 402 failure: subsequent 200 at boundary cannot restore A.
      mod.onUsage(row({ provider: 'a', status: 200, output: 10, time: boundary }), opts)
      assert.deepEqual(mod.strategies['weight-health']({}, [a, c], opts), [1, 0])
    }
  })
}
