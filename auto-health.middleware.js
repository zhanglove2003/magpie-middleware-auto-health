// auto-health.middleware.js — Auto Health routing & quota-eviction middleware for Magpie AI Gateway
//
// Magpie runtime model (see internal/middleware/points.go):
//   - `strategies` and `onUsage` share ONE persistent runtime instance, called one at a time.
//   - Request hooks (`onAccount` / `onResponse` / `onEvent`) run in per-request pooled runtimes.
//     Module-level state is NOT shared between those runtimes.
// Therefore this middleware keeps ALL persistent health state in the strategy + onUsage runtime,
// exposes no request-runtime hooks, and enforces health purely through the seat ordering returned
// by the strategy. Usage rows are matched back to official seat keys (`provider`, `provider@User`,
// `provider#KeyID`) using `provider`, `providerAccount` and `providerKeyId`.
//
// Capabilities:
// 1. Host quota eviction: seat.known && seat.used >= exhaustedThreshold, or seat.resting -> demoted
//    until Magpie reports fresh quota (used below threshold) or the next renewal time (`soon`).
// 2. Error-driven exhaustion: usage row HTTP 402 -> demote the exact account/key until a single
//    gated half-open probe succeeds (or probeCooldownMin / next 00:05 UTC+8 passes).
// 3. Fast-failover circuit breaker: 401/403 trip immediately; transient faults (stalls, 5xx, 429,
//    empty 200) trip after circuitThreshold consecutive failures; exponential backoff; a single
//    half-open probe is promoted to the front after cooldown and only that probe's 200 restores.
// 4. Per-seat (account / API key) isolation: a success or failure on one seat never mutates another.
// 5. Severity-graded penalty with exponential decay + EWMA TTFT & Decode TPS weighting + guards.
// 6. Optional account-order routing (`orderMode: 'account'`): the healthy tier follows the
//    configured seat order, so the first healthy account takes the traffic and later accounts are
//    only used once it is demoted.
// 7. Optional adaptive routing: compare measured speeds within the active pool, temper
//    small samples, and restore the share of a recovered seat gradually.

const DEFAULT_EXHAUSTED_THRESHOLD = 99.5
const DEFAULT_PROBE_COOLDOWN_MS = 60 * 60 * 1000
const DEFAULT_HALF_LIFE_MS = 3 * 60 * 1000
const DEFAULT_TTFT_BASE_MS = 4000
const DEFAULT_TPS_BASE = 100
const DEFAULT_CIRCUIT_THRESHOLD = 2
const DEFAULT_CIRCUIT_COOLDOWN_MS = 3 * 60 * 1000
const MAX_CIRCUIT_COOLDOWN_MS = 15 * 60 * 1000
const SHORT_CANCEL_MS = 2500
const MAX_PENALTY = 10
const MIN_PENALTY_KEEP = 0.05
const PENALTY_ACTIVATE = 0.5
const TTFT_ALPHA = 0.25
const TPS_ALPHA = 0.25
const MIN_TPS_TOKENS = 50
const MIN_TPS_DECODE_MS = 300
const MAX_SAMPLE_TPS = 2000
const STALE_TTL_MS = 30 * 60 * 1000
// A half-open probe stays in flight this long: real generations take minutes (a 505s answer was
// seen in production), so a shorter window throws away a probe that is still answering.
const PROBE_INFLIGHT_MS = 5 * 60 * 1000
// A usage row's `time` is the request start time, captured before routing/strategy runs, so the
// probe request's own row starts at or just before the probe decision (this slack covers routing
// latency) and never after the window closed. Any row started inside the window is that window's
// observation, however long it took to answer.
const PROBE_START_SLACK_MS = 2000
// A probing seat is put back at the front of the order this often, at most this many times per
// window: Magpie's session affinity can keep the first request after the probe decision on another
// seat, and a seat that waits at the back gets no second chance before the window ends.
const PROBE_REPROMOTE_MS = 15 * 1000
const PROBE_REPROMOTE_MAX = 3
// A host-quota-evicted seat is re-checked with one real request this often: a recharge or a reset
// must be noticed in minutes, not after the renewal window the host named (which can be days away).
// A probe that lands and still fails doubles the wait, up to the cap.
const DEFAULT_BALANCE_PROBE_MS = 15 * 60 * 1000
const MAX_BALANCE_PROBE_MS = 120 * 60 * 1000
// A balance probe that answers 200 lets the seat serve again for this long while the host's own
// quota reading (polled, not taken from the reply) catches up; without it the stale reading would
// evict the seat again on the very next routing decision.
const DEFAULT_PROBE_PASS_GRACE_MS = 5 * 60 * 1000
// Healthy-tier ordering. 'weighted' shuffles by weight x speed x health; 'account' emits the
// configured seat order so health only decides whether a seat is in the healthy tier at all.
const ORDER_MODE_WEIGHTED = 'weighted'
const ORDER_MODE_ACCOUNT = 'account'
const ORDER_MODE_ADAPTIVE = 'adaptive'
const PROFILES = {
  fast:     { speed: 1.4, fault: 0.75 },
  balanced: { speed: 0.9, fault: 1 },
  stable:   { speed: 0.4, fault: 1.5 },
}
const PRUNE_INTERVAL_MS = 60 * 1000

const DEFAULT_CFG = {
  exhaustedThreshold: DEFAULT_EXHAUSTED_THRESHOLD,
  probeCooldownMs: DEFAULT_PROBE_COOLDOWN_MS,
  halfLifeMs: DEFAULT_HALF_LIFE_MS,
  ttftBaseMs: DEFAULT_TTFT_BASE_MS,
  tpsBase: DEFAULT_TPS_BASE,
  circuitThreshold: DEFAULT_CIRCUIT_THRESHOLD,
  circuitCooldownMs: DEFAULT_CIRCUIT_COOLDOWN_MS,
  probeInflightMs: PROBE_INFLIGHT_MS,
  probeRepromoteMs: PROBE_REPROMOTE_MS,
  probeRepromoteMax: PROBE_REPROMOTE_MAX,
  balanceProbeMs: DEFAULT_BALANCE_PROBE_MS,
  probePassGraceMs: DEFAULT_PROBE_PASS_GRACE_MS,
  orderMode: ORDER_MODE_WEIGHTED,
  adaptiveProfile: 'balanced',
  accountRecovery: 'immediate',
  recoveryMs: 60000,
}

// All persistent state lives in this module instance (the shared strategy + onUsage runtime).
// seatStates: lowercased official seat key -> record
// Per-provider index of observed seats and usage-only aliases awaiting the first batch.
const seatStates = new Map()
const providerSeats = new Map()
const poolAccounts = new Map()
let lastPruneAt = 0

function resolveConfig(options) {
  if (!options || typeof options !== 'object') return DEFAULT_CFG
  const next = { ...DEFAULT_CFG }
  const th = Number(options.exhaustedThreshold)
  if (Number.isFinite(th) && th > 0 && th <= 100) next.exhaustedThreshold = th
  const cdMin = Number(options.probeCooldownMin)
  if (Number.isFinite(cdMin) && cdMin >= 1) next.probeCooldownMs = cdMin * 60 * 1000
  const cdMs = Number(options.probeCooldownMs)
  if (Number.isFinite(cdMs) && cdMs >= 0) next.probeCooldownMs = cdMs
  const hlMin = Number(options.halfLifeMin)
  if (Number.isFinite(hlMin) && hlMin > 0) next.halfLifeMs = hlMin * 60 * 1000
  const hlMs = Number(options.halfLifeMs)
  if (Number.isFinite(hlMs) && hlMs > 0) next.halfLifeMs = hlMs
  const ttft = Number(options.ttftBaseMs)
  if (Number.isFinite(ttft) && ttft >= 200) next.ttftBaseMs = ttft
  if (
    options.tpsBase !== undefined &&
    options.tpsBase !== null &&
    options.tpsBase !== '' &&
    typeof options.tpsBase !== 'boolean'
  ) {
    const tps = Number(options.tpsBase)
    if (Number.isFinite(tps) && tps >= 0) next.tpsBase = tps
  }
  const cTh = Number(options.circuitThreshold)
  if (Number.isFinite(cTh) && cTh >= 0) next.circuitThreshold = Math.floor(cTh)
  const cCdMin = Number(options.circuitCooldownMin)
  if (Number.isFinite(cCdMin) && cCdMin > 0) next.circuitCooldownMs = cCdMin * 60 * 1000
  const cCdMs = Number(options.circuitCooldownMs)
  if (Number.isFinite(cCdMs) && cCdMs > 0) next.circuitCooldownMs = cCdMs
  const pInflight = Number(options.probeInflightMs)
  if (Number.isFinite(pInflight) && pInflight > 0) next.probeInflightMs = pInflight
  const pReMs = Number(options.probeRepromoteMs)
  if (Number.isFinite(pReMs) && pReMs >= 0) next.probeRepromoteMs = pReMs
  const pReMax = Number(options.probeRepromoteMax)
  if (Number.isFinite(pReMax) && pReMax >= 1) next.probeRepromoteMax = Math.floor(pReMax)
  const bMin = Number(options.balanceProbeMin)
  if (Number.isFinite(bMin) && bMin > 0) next.balanceProbeMs = bMin * 60 * 1000
  const bMs = Number(options.balanceProbeMs)
  if (Number.isFinite(bMs) && bMs > 0) next.balanceProbeMs = bMs
  const gMin = Number(options.probePassGraceMin)
  if (Number.isFinite(gMin) && gMin > 0) next.probePassGraceMs = gMin * 60 * 1000
  const gMs = Number(options.probePassGraceMs)
  if (Number.isFinite(gMs) && gMs >= 0) next.probePassGraceMs = gMs
  const normalized = v => typeof v === 'string' ? v.trim().toLowerCase() : ''
  const mode = normalized(options.orderMode)
  if (mode === ORDER_MODE_ACCOUNT || mode === ORDER_MODE_ADAPTIVE) next.orderMode = mode
  const profile = normalized(options.adaptiveProfile)
  if (profile === 'fast' || profile === 'stable') next.adaptiveProfile = profile
  const recovery = normalized(options.accountRecovery)
  if (recovery === 'stable' || recovery === 'sticky') next.accountRecovery = recovery
  const seconds = Number(options.recoverySec)
  if (Number.isFinite(seconds) && seconds >= 1 && seconds <= 3600) next.recoveryMs = seconds * 1000
  return next
}

function nowMs() {
  return Date.now()
}

// Next 00:05 UTC+8 (aligned with common daily credit check-in resets)
function nextCnResetMs(now) {
  const offset = 8 * 60 * 60 * 1000
  const local = new Date(now + offset)
  const nextUtc = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() + 1,
    0,
    5,
    0,
    0
  )
  return nextUtc - offset
}

function normalizeSoonMs(soon) {
  const n = Number(soon)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? n * 1000 : n
}

// Official seat.soon is an array of unix-ms timestamps ("biggest first"); tolerate a scalar too.
function maxSoonMs(soon) {
  if (Array.isArray(soon)) {
    let best = 0
    for (const v of soon) {
      const n = normalizeSoonMs(v)
      if (n > best) best = n
    }
    return best
  }
  return normalizeSoonMs(soon)
}

// ---------- Seat key parsing & registration ----------

// Official seat keys:
//   subscription account, own account:  providerID
//   subscription account, other:        providerID@Account.User
//   API key provider with >1 key:       providerID#KeyID
function parseSeatKey(rawKey) {
  const key = String(rawKey || '').trim()
  if (!key) return null
  const at = key.indexOf('@')
  const hash = key.indexOf('#')
  let idx = -1
  let suffixKind = 'plain'
  if (at >= 0 && (hash < 0 || at < hash)) {
    idx = at
    suffixKind = 'at'
  } else if (hash >= 0) {
    idx = hash
    suffixKind = 'hash'
  }
  const provider = idx >= 0 ? key.slice(0, idx) : key
  if (!provider) return null
  return { key, provider, suffixKind }
}

function getSeatState(key, now, cfg) {
  const lk = key.toLowerCase()
  let rec = seatStates.get(lk)
  if (!rec) {
    rec = {
      key,
      penalty: 0,
      lastAt: now,
      ewmaTtft: null,
      ewmaTps: null,
      penalized: false,
      ttftSamples: 0,
      tpsSamples: 0,
      lastUsageAt: 0,
      recoveredAt: 0,
      hostUsed: null,
      exhausted: null,
      circuit: null,
      lastSeenAt: now,
    }
    seatStates.set(lk, rec)
  } else {
    rec.key = key
    rec.lastSeenAt = now
    if (cfg.circuitThreshold === 0) rec.circuit = null
  }
  return rec
}

function clearExhausted(rec, why, now) {
  if (!rec.exhausted.probePassedAt) rec.recoveredAt = now
  rec.exhausted = null
  console.log(`auto-health: restored ${rec.key} (${why})`)
}

function providerInfo(lp) {
  let info = providerSeats.get(lp)
  if (!info) {
    info = { seats: new Map(), at: new Set(), hash: new Set() }
    providerSeats.set(lp, info)
  }
  return info
}

// Only unmatched usage can belong to an own account / single key. Resolve the
// entire batch first, including exact keys that follow the plain seat.
function adoptUnboundAlias(plainKey, pending) {
  if (pending.size !== 1) return
  const plainLower = plainKey.toLowerCase()
  const existing = seatStates.get(plainLower)
  if (existing && (existing.exhausted || existing.circuit || existing.penalty > 0 ||
      existing.ewmaTtft != null || existing.ewmaTps != null)) return
  const match = pending.values().next().value
  pending.delete(match)
  const rec = seatStates.get(match)
  if (!rec) return
  seatStates.delete(match)
  rec.key = plainKey
  seatStates.set(plainLower, rec)
}

function registerSeats(seats) {
  const plain = []
  for (const seat of seats) {
    const parsed = parseSeatKey(seat && seat.key)
    if (!parsed) continue
    const info = providerInfo(parsed.provider.toLowerCase())
    const lk = parsed.key.toLowerCase()
    info.seats.set(lk, { key: parsed.key, account: seat.account === true })
    if (parsed.suffixKind === 'plain') {
      plain.push({ key: parsed.key, pending: seat.account === true ? info.at : info.hash })
    } else {
      info[parsed.suffixKind].delete(lk)
    }
  }
  for (const entry of plain) adoptUnboundAlias(entry.key, entry.pending)
}

function resolveUsageSeatKey(row) {
  const provider = String(row.provider || '').trim()
  if (!provider) return null
  const lp = provider.toLowerCase()
  const account = String(row.providerAccount || '').trim()
  const keyId = String(row.providerKeyId || '').trim()
  const info = providerInfo(lp)
  const plain = info.seats.get(lp)
  let match
  if (keyId || account) {
    const key = provider + (keyId ? '#' + keyId : '@' + account)
    const lk = key.toLowerCase()
    match = info.seats.get(lk)
    if (!match && plain && plain.account === !keyId) match = plain
    if (!match) {
      const pending = keyId ? info.hash : info.at
      pending.add(lk)
      return key
    }
  } else {
    match = plain || (info.seats.size === 1 && info.seats.values().next().value)
    if (!match) return provider
  }
  return match.key
}

// ---------- Health scoring helpers ----------

function decayPenalty(rec, now, cfg) {
  const dt = Math.max(0, now - rec.lastAt)
  if (rec.lastUsageAt && now - rec.lastUsageAt > STALE_TTL_MS) {
    rec.penalty = 0
    rec.ewmaTtft = null
    rec.ewmaTps = null
    rec.ttftSamples = 0
    rec.tpsSamples = 0
    rec.lastUsageAt = 0
    rec.penalized = false
  } else if (dt > 0) {
    const decayed = rec.penalty * Math.pow(0.5, dt / cfg.halfLifeMs)
    rec.penalty = decayed < MIN_PENALTY_KEEP ? 0 : decayed
  }
  rec.lastAt = now
}

function updateStat(rec, cls, now, cfg) {
  decayPenalty(rec, now, cfg)
  rec.lastUsageAt = now
  if (cls.kind === 'ok') {
    rec.penalty *= 0.4
    if (rec.penalty < MIN_PENALTY_KEEP) rec.penalty = 0
    if (rec.penalty < PENALTY_ACTIVATE) rec.penalized = false
    if (Number.isFinite(cls.ttft) && cls.ttft > 0 && (cfg.orderMode !== ORDER_MODE_ADAPTIVE || cls.measuredTtft)) {
      rec.ttftSamples++
      rec.ewmaTtft =
        rec.ewmaTtft == null ? cls.ttft : rec.ewmaTtft * (1 - TTFT_ALPHA) + cls.ttft * TTFT_ALPHA
    }
    if (cls.tps != null && cls.tps > 0) {
      rec.tpsSamples++
      rec.ewmaTps =
        rec.ewmaTps == null ? cls.tps : rec.ewmaTps * (1 - TPS_ALPHA) + cls.tps * TPS_ALPHA
    }
  } else if (cls.kind === 'fail' || cls.kind === 'empty' || cls.kind === 'exhausted') {
    if (rec.recoveredAt && now - rec.recoveredAt < cfg.recoveryMs) rec.recoveredAt = now
    rec.penalty = Math.min(MAX_PENALTY, rec.penalty + cls.delta)
    if (!rec.penalized && rec.penalty >= PENALTY_ACTIVATE * 1.5) {
      rec.penalized = true
      console.log(`auto-health: penalized ${rec.key} (${cls.reason}, penalty=${rec.penalty.toFixed(2)})`)
    }
  }
  rec.lastAt = now
}

function evaluateSeat(rec, cfg) {
  let penalty = rec.penalty
  const ttft = rec.ewmaTtft
  let speedFactor = 1.0
  if (ttft != null && ttft > 0) {
    const raw = Math.pow(cfg.ttftBaseMs / ttft, 0.75)
    speedFactor = Math.max(0.25, Math.min(1.5, raw))
    // Latency guard: softly penalize consistently sluggish seats (> 3x ttftBaseMs)
    if (ttft > cfg.ttftBaseMs * 3) {
      const slowRatio = Math.min(3, ttft / (cfg.ttftBaseMs * 3))
      penalty += (slowRatio - 1) * 1.2
    }
  }
  const tps = rec.ewmaTps
  if (cfg.tpsBase > 0 && tps != null && tps > 0) {
    const tpsRatio = tps / cfg.tpsBase
    const tpsFactor = Math.max(0.35, Math.min(1.5, Math.pow(tpsRatio, 0.6)))
    speedFactor = Math.max(0.2, Math.min(2.0, speedFactor * tpsFactor))
    // Throughput guard: softly penalize consistently slow decoders (< 40% of tpsBase)
    if (tpsRatio < 0.4) {
      penalty += Math.min(1.2, (0.4 - tpsRatio) * 3.5)
    }
  }
  return { penalty, speedFactor }
}

// Compare against peers in the same active pool. With only one measured seat,
// fall back to the configured baseline instead of comparing it with itself.
function poolMedian(active, metric, fallback) {
  const values = []
  for (const { rec } of active) {
    if (rec && rec[metric] > 0) values.push(rec[metric])
  }
  if (values.length < 2) return fallback
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}

function recoveryProgress(rec, now, cfg) {
  if (!rec || !rec.recoveredAt) return 1
  return Math.min(1, Math.max(0, (now - rec.recoveredAt) / cfg.recoveryMs))
}

function adaptiveFactor(rec, ttftBase, tpsBase, profile, progress) {
  // Bound outliers before applying sample confidence, independently per metric.
  const ratio = (value, samples) =>
    Math.pow(Math.max(0.25, Math.min(4, value)), Math.min(1, samples / 5))
  const latency = rec.ttftSamples ? ratio(ttftBase / rec.ewmaTtft, rec.ttftSamples) : 1
  const throughput = tpsBase && rec.tpsSamples ? ratio(rec.ewmaTps / tpsBase, rec.tpsSamples) : 1
  const speed = Math.pow(latency, 0.6) * Math.pow(throughput, 0.4)
  return Math.pow(speed, profile.speed) * (0.2 + 0.8 * progress)
}

function orderActive(pool, active, now, cfg) {
  // Only normal traffic selects the incumbent. Probe promotions are temporary.
  if (cfg.orderMode === ORDER_MODE_ACCOUNT && cfg.accountRecovery === 'sticky') {
    const incumbent = poolAccounts.get(pool)
    const idx = incumbent ? active.findIndex(item => item.rec === incumbent.rec) : -1
    if (idx > 0) active.unshift(active.splice(idx, 1)[0])
    if (active.length && active[0].rec) poolAccounts.set(pool, { rec: active[0].rec, lastSeenAt: now })
    else poolAccounts.delete(pool)
    return
  }
  poolAccounts.delete(pool)
  if (cfg.orderMode === ORDER_MODE_ACCOUNT) {
    // Within each tier preserve configured order, even if all seats just recovered.
    if (cfg.accountRecovery === 'stable') {
      const waiting = item => recoveryProgress(item.rec, now, cfg) < 1
      active.sort((a, b) => waiting(a) - waiting(b) || a.i - b.i)
    }
    return
  }

  const adaptive = cfg.orderMode === ORDER_MODE_ADAPTIVE
  const profile = PROFILES[cfg.adaptiveProfile]
  for (const { rec } of active) if (rec) decayPenalty(rec, now, cfg)
  const ttft = adaptive && poolMedian(active, 'ewmaTtft', cfg.ttftBaseMs)
  const tps = adaptive && cfg.tpsBase && poolMedian(active, 'ewmaTps', cfg.tpsBase)
  let minPenalty = Infinity
  for (const item of active) {
    const rec = item.rec
    if (!rec) item.ev = { penalty: 0, speedFactor: 1 }
    else if (!adaptive) item.ev = evaluateSeat(rec, cfg)
    else item.ev = {
      penalty: rec.penalty,
      speedFactor: adaptiveFactor(rec, ttft, tps, profile, recoveryProgress(rec, now, cfg)),
    }
    minPenalty = Math.min(minPenalty, item.ev.penalty)
  }

  // Independent exponential clocks give weighted sampling without replacement
  // in O(n log n), preserving the configured ratios at every rank.
  for (const item of active) {
    const base = Math.max(0.01, Number(item.seat.weight) || 1)
    const penalty = item.ev.penalty - minPenalty
    const health = penalty >= PENALTY_ACTIVATE ? Math.pow(2.2, -penalty * (adaptive ? profile.fault : 1)) : 1
    const weight = Math.max(1e-6, base * item.ev.speedFactor * health)
    item.rank = -Math.log(1 - Math.random()) / weight
  }
  active.sort((a, b) => a.rank - b.rank || a.i - b.i)
}

// ---------- Circuit breaker ----------

function circuitCooldownFor(trips, cfg) {
  return Math.min(MAX_CIRCUIT_COOLDOWN_MS, cfg.circuitCooldownMs * Math.pow(2, trips - 1))
}

function newProbeState() {
  return {
    probeStartedAt: 0,
    probeFrom: 0,
    probeUntil: 0,
    probeAfter: 0,
    promoteCount: 0,
    lastPromoteAt: 0,
  }
}

// Retain a window for late replies only if it expired without a verdict.
// A failed probe, or a successful balance probe, consumes the window and sets
// a floor so the next round's routing slack cannot accept an earlier reply.
function finishProbe(probe, timedOut = false, decidedAt = 0) {
  const hadWindow = probe.probeStartedAt > 0 || probe.probeUntil > 0
  probe.probeStartedAt = 0
  if (!timedOut) {
    if (hadWindow && decidedAt > 0) probe.probeAfter = Math.max(probe.probeAfter || 0, decidedAt)
    probe.probeFrom = 0
    probe.probeUntil = 0
    probe.outerProbe = false
  }
}

function tripCircuit(rec, c, reason, now, cfg, countTrip, cooldownMs) {
  if (countTrip) c.trips = Math.min(4, c.trips + 1)
  const cooldown =
    Number.isFinite(cooldownMs) && cooldownMs > 0
      ? cooldownMs
      : circuitCooldownFor(Math.max(1, c.trips), cfg)
  c.fails++
  c.lastFailAt = now
  c.reason = reason
  c.openUntil = now + cooldown
  c.openedAt = now
  finishProbe(c, !countTrip, countTrip ? now : 0)
  console.log(`auto-health: circuit open ${rec.key} (${reason}) for ${Math.round(cooldown / 1000)}s`)
}

function recordCircuitFail(rec, reason, now, cfg, immediate, rowTime) {
  if (cfg.circuitThreshold <= 0) return
  let c = rec.circuit
  if (!c) {
    c = {
      fails: 0,
      trips: 0,
      openUntil: 0,
      openedAt: 0,
      ...newProbeState(),
      lastFailAt: 0,
      lastFailStart: 0,
      reason: '',
    }
    rec.circuit = c
  }

  // An empty timeout is still undecided. Its first matching failure counts
  // even if it was delivered after the timeout reopened the circuit.
  if (matchesProbe(c, rowTime)) {
    tripCircuit(rec, c, reason, now, cfg, true)
    return
  }
  if (c.probeStartedAt || rowTime < c.openedAt - PROBE_START_SLACK_MS) return

  // Already benched by an open circuit: the seating order is what enforces demotion, so one more
  // report of the same failure must not escalate the cooldown.
  if (c.openUntil > now) return

  if (c.lastFailAt > 0 && now - c.lastFailAt > Math.max(cfg.halfLifeMs * 2, cfg.circuitCooldownMs)) {
    c.fails = 0
    c.trips = 0
  }
  if (immediate || c.fails + 1 >= cfg.circuitThreshold) {
    tripCircuit(rec, c, reason, now, cfg, true)
  } else {
    c.fails++
    c.lastFailAt = now
    c.lastFailStart = Math.max(c.lastFailStart, rowTime)
    c.reason = reason
  }
}

// No usage row started inside the probe window: the seat was never tried (session affinity kept
// the requests on another seat) or it never answered. Nothing was learned about its health, so the
// backoff does not grow: it is re-benched at the base cooldown and promoted again after that.
function expireCircuitProbe(rec, c, now, cfg) {
  if (!(c.probeStartedAt > 0) || now <= c.probeUntil) return
  console.log(`auto-health: circuit probe timeout ${rec.key}`)
  tripCircuit(rec, c, 'probe-timeout', now, cfg, false, cfg.circuitCooldownMs)
}

// ---------- Exhaustion state ----------

function expireExhaustedProbe(rec, ex, now, cfg) {
  if (!(ex.probeStartedAt > 0) || now <= ex.probeUntil) return
  finishProbe(ex, true)
  // A window with no row was never tried: it re-arms at the same level, it does not back off.
  ex.until = now + (ex.source === 'quota' ? balanceCooldownFor(ex.balanceTries || 0, cfg) : cfg.probeCooldownMs)
  ex.reason = 'probe-timeout'
  console.log(`auto-health: exhausted probe timeout ${rec.key}`)
}

function balanceCooldownFor(tries, cfg) {
  return Math.min(MAX_BALANCE_PROBE_MS, cfg.balanceProbeMs * Math.pow(2, Math.max(0, tries)))
}

function matchesProbe(probe, rowTime) {
  return !!probe && probe.probeUntil > 0 && rowTime >= probe.probeFrom && rowTime <= probe.probeUntil
}

function carryProbeWindow(target, source, now) {
  target.probeAfter = Math.max(target.probeAfter || 0, source.probeAfter || 0)
  const newer =
    source.probeUntil > 0 &&
    (source.probeUntil > (target.probeUntil || 0) ||
      (source.probeUntil === target.probeUntil && source.probeStartedAt > 0 && !target.probeStartedAt))
  if (!newer) return
  target.probeFrom = source.probeFrom
  target.probeUntil = source.probeUntil
  target.outerProbe = true
  // Keep a live outer probe active only if the fallback cooldown has already elapsed;
  // while cooling, retain the matching window passively so repromoteProbe cannot
  // bypass pendingError.until and out-of-window auth errors can still trip the circuit.
  if (source.probeStartedAt > 0 && now >= target.until) {
    target.probeStartedAt = source.probeStartedAt
    target.promoteCount = source.promoteCount || 0
    target.lastPromoteAt = source.lastPromoteAt || 0
  } else {
    target.probeStartedAt = 0
    target.promoteCount = 0
    target.lastPromoteAt = 0
  }
}

// A below-threshold poll can be older than the HTTP 402. Only a decrease in
// usage proves replenishment. Without a baseline, remember the first reading.
function syncHostQuota(rec, seat, now, cfg) {
  const used = Number(seat.used)
  const known = seat.known === true && Number.isFinite(used)
  const resting = seat.resting === true
  let prev = rec.exhausted
  rec.hostUsed = known ? used : null
  // Record the first valid reading for a 402 before any host block moves it to pendingError.
  const err = prev && prev.source === 'error' ? prev : prev?.pendingError
  if (err && known && err.usedAtFailure == null) err.usedAtFailure = used
  if (!resting && !(known && used >= cfg.exhaustedThreshold)) {
    // A temporary host block must not erase an earlier HTTP 402.
    if (prev && prev.pendingError) {
      const pending = prev.pendingError
      carryProbeWindow(pending, prev, now)
      prev = pending
      rec.exhausted = prev
    }
    if (prev && prev.source === 'quota') {
      clearExhausted(rec, known ? 'credits-restored' : 'host-unrested', now)
    } else if (prev && known && used < prev.usedAtFailure) {
      clearExhausted(rec, 'credits-restored', now)
    }
    return false
  }

  const reason = resting ? 'resting' : 'quota-exhausted'
  if (prev && prev.source === 'quota') {
    if (probePassed(rec, now, cfg)) return false
    if (prev.probePassedAt > 0) {
      prev.probePassedAt = 0
      prev.until = now + balanceCooldownFor(prev.balanceTries, cfg)
      console.log(`auto-health: evicted ${rec.key} (${reason})`)
    }
    prev.reason = reason
    return true
  }
  const soonMs = maxSoonMs(seat.soon)
  const cap = now + cfg.balanceProbeMs
  const next = newHostQuotaRecord(reason, soonMs > now ? Math.min(soonMs, cap) : cap)
  if (prev) {
    next.probeAfter = prev.probeAfter || 0
    if (prev.outerProbe && prev.probeUntil > 0) {
      next.probeStartedAt = prev.probeStartedAt
      next.probeFrom = prev.probeFrom
      next.probeUntil = prev.probeUntil
      next.promoteCount = prev.promoteCount || 0
      next.lastPromoteAt = prev.lastPromoteAt || 0
      next.outerProbe = true
      // Detach from inner error so it cannot be replayed twice or shadow a later round.
      prev.probeStartedAt = 0
      prev.probeFrom = 0
      prev.probeUntil = 0
      prev.promoteCount = 0
      prev.lastPromoteAt = 0
      prev.outerProbe = false
    }
    next.pendingError = prev
  }
  rec.exhausted = next
  console.log(`auto-health: evicted ${rec.key} (${reason})`)
  return true
}

function newHostQuotaRecord(reason, until) {
  return {
    source: 'quota',
    reason,
    until,
    balanceTries: 0,
    probePassedAt: 0,
    ...newProbeState(),
  }
}

// A quota-sourced eviction whose balance probe passed: the seat serves again while the host's
// polled quota reading catches up. True while that grace lasts.
function probePassed(rec, now, cfg) {
  const ex = rec.exhausted
  return !!(
    ex &&
    ex.source === 'quota' &&
    ex.probePassedAt > 0 &&
    now - ex.probePassedAt < cfg.probePassGraceMs
  )
}

function startProbe(rec, now, cfg) {
  const probeUntil = now + cfg.probeInflightMs
  let started = false
  for (const probe of [rec.exhausted, rec.circuit]) {
    if (!probe || (probe === rec.exhausted && probePassed(rec, now, cfg))) continue
    // If all seats are cooling, the chosen fallback is a real probe too.
    if (probe === rec.circuit && !probe.openUntil) continue
    probe.probeStartedAt = now
    if (probe.outerProbe && probe.probeUntil >= now) {
      // Reactivate a carried live outer probe window without pushing probeFrom past now.
      probe.probeUntil = Math.max(probe.probeUntil, probeUntil)
    } else {
      // Routing slack must never overlap a previous window or a decided failure.
      const floor = probe.probeAfter > 0 ? Math.min(now, probe.probeAfter + 1) : 0
      probe.probeFrom = Math.max(now - PROBE_START_SLACK_MS, probe.probeUntil + 1, floor)
      probe.probeUntil = probeUntil
    }
    probe.promoteCount = 1 // the probe decision itself is the window's first promotion
    probe.lastPromoteAt = now
    probe.outerProbe = false
    started = true
  }
  if (started) console.log(`auto-health: half-open probe ${rec.key}`)
}

// While a probe is in flight the seat is put back at the front now and then (throttled, capped per
// window): Magpie's session affinity can keep the first request after the probe decision on the
// conversation's cached seat, and a seat waiting at the back would never be tried again.
function repromoteProbe(rec, now, cfg) {
  let promoted = false
  for (const probe of [rec.exhausted, rec.circuit]) {
    if (!probe || !(probe.probeStartedAt > 0)) continue
    if (probe.promoteCount >= cfg.probeRepromoteMax) continue
    if (now - probe.lastPromoteAt < cfg.probeRepromoteMs) continue
    probe.promoteCount++
    probe.lastPromoteAt = now
    promoted = true
  }
  return promoted
}

function acceptSuccess(rec, rowTime, now) {
  const ex = rec.exhausted
  const c = rec.circuit
  const exMatch = matchesProbe(ex, rowTime)
  const cirMatch = matchesProbe(c, rowTime)
  // Discard stale successes before they can also change the speed or penalty.
  const started = Math.min(rowTime, now)
  if (ex && !exMatch && started < ex.until) return false
  if (c && !cirMatch && (started < c.openUntil || rowTime < c.lastFailStart)) return false
  if (exMatch) {
    const how = ex.probeStartedAt ? 'probe 200' : 'late-probe-200'
    rec.recoveredAt = now
    if (ex.source === 'quota') {
      ex.probePassedAt = now
      ex.pendingError = null
      finishProbe(ex, false, now)
      ex.until = 0
    } else {
      rec.exhausted = null
    }
    console.log(`auto-health: restored ${rec.key} (${how})`)
  } else if (ex && ex.source === 'error') {
    clearExhausted(rec, 'recovered 200', now)
  }

  if (!c) return true
  const how = cirMatch ? (c.probeStartedAt ? 'probe 200' : 'late-probe-200') : 'recovered 200'
  if (c.openUntil > 0) rec.recoveredAt = now
  rec.circuit = null
  console.log(`auto-health: circuit closed ${rec.key} (${how})`)
  return true
}

function failBalanceProbe(rec, ex, reason, now, cfg) {
  finishProbe(ex, false, now)
  ex.balanceTries = Math.min(4, ex.balanceTries + 1)
  const cooldown = balanceCooldownFor(ex.balanceTries, cfg)
  ex.until = now + cooldown
  console.log(`auto-health: balance probe failed ${rec.key} (${reason}, next ${Math.round(cooldown / 60000)}m)`)
}

function newPaymentError(rec, reason, now, cfg) {
  return {
    source: 'error',
    usedAtFailure: rec.hostUsed,
    reason,
    until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
    ...newProbeState(),
  }
}

function settlePendingProbeFailure(rec, ex, pending, cls, now, cfg) {
  if (cls.kind === 'exhausted') {
    const nextErr = newPaymentError(rec, cls.reason, now, cfg)
    nextErr.probeAfter = Math.max(ex.probeAfter || 0, pending.probeAfter || 0, now)
    ex.probeAfter = Math.max(ex.probeAfter || 0, now)
    ex.pendingError = nextErr
    return
  }
  finishProbe(pending, false, now)
  pending.until = now + cfg.probeCooldownMs
  ex.probeAfter = Math.max(ex.probeAfter || 0, pending.probeAfter || 0)
  console.log(`auto-health: exhausted probe failed ${rec.key} (${cls.reason})`)
}

function handleExhaustedFailure(rec, cls, now, cfg, rowTime) {
  const prev = rec.exhausted
  const cir = rec.circuit
  const exMatch = matchesProbe(prev, rowTime)
  if (matchesProbe(cir, rowTime)) tripCircuit(rec, cir, cls.reason, now, cfg, true)
  if (prev && prev.source === 'quota') {
    const pending = prev.pendingError
    // Keep the HTTP verdict if the host later loses its reading. The host's
    // balance probe schedule remains independent of this fallback cooldown.
    if (matchesProbe(pending, rowTime)) {
      settlePendingProbeFailure(rec, prev, pending, cls, now, cfg)
    } else if (exMatch || !pending || now >= pending.until) {
      const nextErr = newPaymentError(rec, cls.reason, now, cfg)
      nextErr.probeAfter = Math.max(prev.probeAfter || 0, pending?.probeAfter || 0, exMatch ? now : 0)
      prev.pendingError = nextErr
    }
    // Only a hit on the outer host quota window advances the balance ladder.
    if (exMatch) {
      failBalanceProbe(rec, prev, cls.reason, now, cfg)
    } else if (prev.probePassedAt > 0) {
      prev.probePassedAt = 0
      prev.until = now + balanceCooldownFor(prev.balanceTries, cfg)
      console.log(`auto-health: balance grace over ${rec.key} (${cls.reason})`)
    }
    return
  }

  if (prev && !exMatch && now < prev.until) return
  const next = newPaymentError(rec, cls.reason, now, cfg)
  if (exMatch) next.probeAfter = Math.max(prev.probeAfter || 0, now)
  rec.exhausted = next
  console.log(`auto-health: exhausted ${rec.key} (${cls.reason}${exMatch ? ', probe failed' : ''})`)
}

function handleTransientFailure(rec, cls, now, cfg, rowTime) {
  const ex = rec.exhausted
  const pending = ex?.source === 'quota' ? ex.pendingError : null
  if (matchesProbe(ex, rowTime)) {
    if (ex.source === 'quota') {
      failBalanceProbe(rec, ex, cls.reason, now, cfg)
    } else {
      finishProbe(ex, false, now)
      ex.until = now + cfg.probeCooldownMs
      console.log(`auto-health: exhausted probe failed ${rec.key} (${cls.reason})`)
    }
  }
  if (matchesProbe(pending, rowTime)) {
    settlePendingProbeFailure(rec, ex, pending, cls, now, cfg)
  }
  recordCircuitFail(rec, cls.reason, now, cfg, cls.immediate, rowTime)
}

// ---------- Usage classification (official usageRow fields) ----------

function classifyUsage(row) {
  const status = Number(row.status)
  const ms = Number(row.ms) || 0
  const output = Number(row.output) || 0
  const reasoning = Number(row.reasoning) || 0
  const rawTtft = Number(row.ttftMs) > 0 ? Number(row.ttftMs) : Number(row.ttft_ms)
  const ttft = rawTtft > 0 ? rawTtft : ms > 0 ? ms : null

  if (status === 200) {
    // Magpie's output includes reasoning. Also accept reasoning-only rows.
    const totalOut = Math.max(0, output, reasoning)
    if (totalOut <= 0) {
      return { kind: 'empty', delta: 0.8, ttft: null, tps: null, reason: 'empty-200', immediate: false }
    }
    const decodeMs = rawTtft > 0 ? ms - rawTtft : 0
    const tps =
      totalOut >= MIN_TPS_TOKENS && decodeMs >= MIN_TPS_DECODE_MS
        ? Math.min(MAX_SAMPLE_TPS, totalOut / (decodeMs / 1000))
        : null
    return { kind: 'ok', delta: 0, ttft, measuredTtft: rawTtft > 0, tps, reason: 'ok', immediate: false }
  }

  if (status === 402) {
    return { kind: 'exhausted', delta: 3.0, ttft: null, reason: 'http-402-payment-required', immediate: true }
  }

  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'ignore', delta: 0, ttft: null, reason: `client-${status}`, immediate: false }
  }

  if (status === 499) {
    if (ms > 0 && ms < SHORT_CANCEL_MS) {
      return { kind: 'ignore', delta: 0, ttft: null, reason: 'short-cancel-499', immediate: false }
    }
    const delta = output === 0 ? 1.6 : 1.0
    return {
      kind: 'fail',
      delta,
      ttft: null,
      reason: output === 0 ? 'stall-499' : 'stream-drop-499',
      immediate: false,
    }
  }

  if (status === 401 || status === 403) {
    return { kind: 'fail', delta: 2.5, ttft: null, reason: `auth-${status}`, immediate: true }
  }

  if (status === 429) {
    return { kind: 'fail', delta: 1.8, ttft: null, reason: 'rate-limit-429', immediate: false }
  }

  if (!Number.isFinite(status) || status === 0 || status >= 500) {
    return {
      kind: 'fail',
      delta: 2.0,
      ttft: null,
      reason: `upstream-${Number.isFinite(status) ? status : 0}`,
      immediate: false,
    }
  }

  return { kind: 'fail', delta: 1.0, ttft: null, reason: `http-${status}`, immediate: false }
}

function maybePrune(now) {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
  lastPruneAt = now
  // Traffic on other seats must not refresh these timestamps. Keep outstanding
  // cooldowns even when they are longer than the idle TTL.
  for (const [lk, rec] of seatStates) {
    if (now - rec.lastSeenAt <= STALE_TTL_MS) continue
    const ex = rec.exhausted
    const c = rec.circuit
    if (ex && (ex.until >= now || ex.probeUntil >= now)) continue
    if (ex && ex.pendingError && ex.pendingError.until >= now) continue
    if (c && (c.openUntil >= now || c.probeUntil >= now)) continue
    seatStates.delete(lk)
  }
  for (const [pool, entry] of poolAccounts) {
    if (now - entry.lastSeenAt > STALE_TTL_MS) poolAccounts.delete(pool)
  }
  for (const [lp, info] of providerSeats) {
    for (const lk of info.seats.keys()) {
      if (!seatStates.has(lk)) info.seats.delete(lk)
    }
    for (const pending of [info.at, info.hash]) {
      for (const lk of pending) if (!seatStates.has(lk)) pending.delete(lk)
    }
    if (!info.seats.size && !info.at.size && !info.hash.size) providerSeats.delete(lp)
  }
}

// ---------- Hook: onUsage (shared strategy runtime) ----------

export function onUsage(row, options) {
  if (!row || typeof row !== 'object') return
  // Gateway-level rejections (auth to the gateway, validation, etc.) never reached a provider.
  if (row.rejected === true) return

  const cls = classifyUsage(row)
  if (cls.kind === 'ignore') return

  const cfg = resolveConfig(options)
  const now = nowMs()
  maybePrune(now)
  const seatKey = resolveUsageSeatKey(row)
  if (!seatKey) return

  const rec = getSeatState(seatKey, now, cfg)
  const rawTime = Number(row.time)
  const rowTime = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : now

  // Out-of-window rows must not decide a live probe or contaminate its score.
  const ex = rec.exhausted
  const pending = ex?.source === 'quota' ? ex.pendingError : null
  for (const probe of [ex, rec.circuit]) {
    if (probe && probe.probeStartedAt && !matchesProbe(probe, rowTime)) {
      if (cls.kind !== 'ok' && matchesProbe(pending, rowTime)) {
        settlePendingProbeFailure(rec, ex, pending, cls, now, cfg)
      }
      return
    }
  }
  if (cls.kind === 'ok') {
    if (!acceptSuccess(rec, rowTime, now)) return
  } else if (cls.kind === 'exhausted') {
    handleExhaustedFailure(rec, cls, now, cfg, rowTime)
  } else {
    handleTransientFailure(rec, cls, now, cfg, rowTime)
  }
  updateStat(rec, cls, now, cfg)
}

// ---------- Hook: strategies['weight-health'] (shared strategy runtime) ----------

export const strategies = {
  'weight-health': (pool, seats, options) => {
    if (!Array.isArray(seats) || seats.length === 0) return []
    const cfg = resolveConfig(options)
    const now = nowMs()
    maybePrune(now)
    registerSeats(seats)

    const active = []
    const waiting = [] // a half-open probe is in flight and this call leaves it waiting
    const reprobing = [] // a probe in flight that is put back at the front of this order
    const probeCandidates = [] // cooldown elapsed, ready for the single half-open probe
    const blockedCooling = [] // circuit cooling or error-exhausted cooling
    const blockedHost = [] // host-reported quota exhausted / resting

    for (let i = 0; i < seats.length; i++) {
      const seat = seats[i] || {}
      const parsed = parseSeatKey(seat.key)
      if (!parsed) {
        // Never let an unknown seat shape break the permutation contract.
        active.push({ i, seat, rec: null })
        continue
      }
      const rec = getSeatState(parsed.key, now, cfg)

      const hostBlocked = syncHostQuota(rec, seat, now, cfg)
      if (rec.exhausted) expireExhaustedProbe(rec, rec.exhausted, now, cfg)
      if (rec.circuit) expireCircuitProbe(rec, rec.circuit, now, cfg)
      // Balance grace lifts the quota restriction alone. Both gates must be
      // ready before a probe can be promoted, even when quota is host-reported.
      const hasEx = !!rec.exhausted && !probePassed(rec, now, cfg)
      // A circuit record only benches a seat once it has actually tripped. Below the threshold
      // (fails counted, openUntil still 0) the seat is healthy and must stay in the active pool
      // instead of being promoted as a probe candidate.
      const hasCir = !!(rec.circuit && rec.circuit.openUntil > 0)
      if (!hasEx && !hasCir) {
        active.push({ i, seat, rec })
        continue
      }

      const exProbing = hasEx && rec.exhausted.probeStartedAt > 0
      const cirProbing = hasCir && rec.circuit.probeStartedAt > 0
      // An early fail-open probe keeps its original window on subsequent calls.
      const due = Math.max(
        hasEx && !exProbing ? rec.exhausted.until : 0,
        hasCir && !cirProbing ? rec.circuit.openUntil : 0
      )
      if (now < due) {
        const blocked = hostBlocked ? blockedHost : blockedCooling
        blocked.push({ i, due })
        continue
      }

      if (exProbing || cirProbing) {
        const until = Math.max(
          exProbing ? rec.exhausted.probeUntil : 0,
          cirProbing ? rec.circuit.probeUntil : 0
        )
        // The first request after the probe decision may be kept on its cached seat by Magpie's
        // session affinity, so a probing seat is put back at the front now and then (throttled and
        // capped per window) instead of waiting at the back for the whole window.
        if (repromoteProbe(rec, now, cfg)) reprobing.push({ i, due: until })
        else waiting.push({ i, due: until })
        continue
      }

      probeCandidates.push({ i, due })
    }

    probeCandidates.sort((a, b) => a.due - b.due || a.i - b.i)
    reprobing.sort((a, b) => a.due - b.due || a.i - b.i)
    blockedCooling.sort((a, b) => a.due - b.due || a.i - b.i)
    blockedHost.sort((a, b) => a.due - b.due || a.i - b.i)

    let chosen = null
    if (probeCandidates.length > 0) {
      chosen = probeCandidates.shift()
    } else if (
      active.length === 0 &&
      waiting.length === 0 &&
      reprobing.length === 0 &&
      blockedCooling.length > 0
    ) {
      // Nothing can serve: fail-open on the earliest cooling seat. Host-quota-blocked seats stay
      // last because host quota is authoritative and refreshes on its own.
      chosen = blockedCooling.shift()
    }

    if (chosen) {
      const parsed = parseSeatKey(seats[chosen.i] && seats[chosen.i].key)
      const rec = parsed ? seatStates.get(parsed.key.toLowerCase()) : null
      if (rec) startProbe(rec, now, cfg)
    }

    orderActive(pool, active, now, cfg)
    const order = []
    if (chosen) order.push(chosen.i)
    for (const w of reprobing) order.push(w.i)
    for (const item of active) order.push(item.i)
    for (const w of waiting) order.push(w.i)
    for (const w of probeCandidates) order.push(w.i)
    for (const b of blockedCooling) order.push(b.i)
    for (const b of blockedHost) order.push(b.i)
    return order
  },
}
