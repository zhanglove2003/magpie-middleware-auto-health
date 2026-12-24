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
const CIRCUIT_FAIL_DEDUP_MS = 1500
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
}
let cachedOptionsRef = null
let cachedCfg = DEFAULT_CFG

// All persistent state lives in this module instance (the shared strategy + onUsage runtime).
// seatStates: lowercased official seat key -> record
// providerSeats: lowercased provider id -> { provider, seats: Map<lowerKey, { key, account, suffixKind, suffix, lastSeenAt }> }
const seatStates = new Map()
const providerSeats = new Map()
let lastPruneAt = 0

function resolveConfig(options) {
  if (!options || typeof options !== 'object') return DEFAULT_CFG
  if (options === cachedOptionsRef) return cachedCfg

  const next = {
    exhaustedThreshold: DEFAULT_CFG.exhaustedThreshold,
    probeCooldownMs: DEFAULT_CFG.probeCooldownMs,
    halfLifeMs: DEFAULT_CFG.halfLifeMs,
    ttftBaseMs: DEFAULT_CFG.ttftBaseMs,
    tpsBase: DEFAULT_CFG.tpsBase,
    circuitThreshold: DEFAULT_CFG.circuitThreshold,
    circuitCooldownMs: DEFAULT_CFG.circuitCooldownMs,
    probeInflightMs: DEFAULT_CFG.probeInflightMs,
    probeRepromoteMs: DEFAULT_CFG.probeRepromoteMs,
    probeRepromoteMax: DEFAULT_CFG.probeRepromoteMax,
    balanceProbeMs: DEFAULT_CFG.balanceProbeMs,
    probePassGraceMs: DEFAULT_CFG.probePassGraceMs,
    orderMode: DEFAULT_CFG.orderMode,
  }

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
  // Only the exact 'account' mode is accepted (case/space tolerant); anything else stays weighted.
  const om = typeof options.orderMode === 'string' ? options.orderMode.trim().toLowerCase() : ''
  if (om === ORDER_MODE_ACCOUNT) next.orderMode = ORDER_MODE_ACCOUNT

  cachedOptionsRef = options
  cachedCfg = next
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
  let suffix = ''
  if (at >= 0 && (hash < 0 || at < hash)) {
    idx = at
    suffixKind = 'at'
    suffix = key.slice(at + 1)
  } else if (hash >= 0) {
    idx = hash
    suffixKind = 'hash'
    suffix = key.slice(hash + 1)
  }
  const provider = idx >= 0 ? key.slice(0, idx) : key
  if (!provider) return null
  return { key, provider, suffixKind, suffix }
}

function getSeatState(key, now) {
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
      exhausted: null,
      circuit: null,
      lastSeenAt: now,
    }
    seatStates.set(lk, rec)
  } else {
    rec.key = key
    rec.lastSeenAt = now
  }
  return rec
}

function clearExhausted(rec, why) {
  if (!rec.exhausted) return
  rec.exhausted = null
  console.log(`auto-health: restored ${rec.key} (${why})`)
}

// When a provider's usage rows were recorded before its seats were ever seen by the strategy
// (e.g. the group had a single candidate, so Magpie never called the strategy), state may sit
// under a canonical suffixed key while the official seat key is plain (own account / single key).
// Adopt that single unbound record when the plain seat appears.
function adoptUnboundAlias(plainKey, providerLower, marker) {
  const info = providerSeats.get(providerLower)
  const observed = info ? new Set(info.seats.keys()) : new Set()
  const prefix = providerLower + marker
  let match = null
  for (const lk of seatStates.keys()) {
    if (!lk.startsWith(prefix) || observed.has(lk)) continue
    if (match !== null) return // ambiguous: more than one unbound alias
    match = lk
  }
  if (match === null) return
  const plainLower = plainKey.toLowerCase()
  const existing = seatStates.get(plainLower)
  if (existing && (existing.exhausted || existing.circuit || existing.penalty > 0 || existing.ewmaTtft != null || existing.ewmaTps != null)) {
    return
  }
  const rec = seatStates.get(match)
  seatStates.delete(match)
  if (existing) seatStates.delete(plainLower)
  rec.key = plainKey
  seatStates.set(plainLower, rec)
}

function registerSeats(seats, now) {
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i]
    const parsed = parseSeatKey(seat && seat.key)
    if (!parsed) continue
    const lp = parsed.provider.toLowerCase()
    let info = providerSeats.get(lp)
    if (!info) {
      info = { provider: parsed.provider, seats: new Map() }
      providerSeats.set(lp, info)
    } else {
      info.provider = parsed.provider
    }
    info.seats.set(parsed.key.toLowerCase(), {
      key: parsed.key,
      account: seat.account === true,
      suffixKind: parsed.suffixKind,
      suffix: parsed.suffix,
      lastSeenAt: now,
    })
    if (parsed.suffixKind === 'plain') {
      adoptUnboundAlias(parsed.key, lp, seat.account === true ? '@' : '#')
    }
    getSeatState(parsed.key, now)
  }
}

function resolveUsageSeatKey(row) {
  const provider = String(row.provider || '').trim()
  if (!provider) return null
  const lp = provider.toLowerCase()
  const account = String(row.providerAccount || '').trim()
  const keyId = String(row.providerKeyId || '').trim()
  const info = providerSeats.get(lp)

  if (info) {
    if (keyId) {
      const direct = info.seats.get(`${lp}#${keyId.toLowerCase()}`)
      if (direct) return direct.key
      for (const s of info.seats.values()) {
        if (s.suffixKind === 'hash' && s.suffix.toLowerCase() === keyId.toLowerCase()) return s.key
      }
      const plain = info.seats.get(lp)
      if (plain && plain.suffixKind === 'plain' && plain.account === false) return plain.key
      return `${provider}#${keyId}`
    }
    if (account) {
      const direct = info.seats.get(`${lp}@${account.toLowerCase()}`)
      if (direct) return direct.key
      for (const s of info.seats.values()) {
        if (s.suffixKind === 'at' && s.suffix.toLowerCase() === account.toLowerCase()) return s.key
      }
      const plain = info.seats.get(lp)
      if (plain && plain.suffixKind === 'plain' && plain.account === true) return plain.key
      return `${provider}@${account}`
    }
    const plain = info.seats.get(lp)
    if (plain) return plain.key
    if (info.seats.size === 1) return info.seats.values().next().value.key
    return provider
  }

  if (keyId) return `${provider}#${keyId}`
  if (account) return `${provider}@${account}`
  return provider
}

// ---------- Health scoring helpers ----------

function decayPenalty(rec, now, cfg) {
  const dt = Math.max(0, now - rec.lastAt)
  if (dt > STALE_TTL_MS) {
    rec.penalty = 0
    rec.ewmaTtft = null
    rec.ewmaTps = null
    rec.penalized = false
  } else if (dt > 0) {
    const decayed = rec.penalty * Math.pow(0.5, dt / cfg.halfLifeMs)
    rec.penalty = decayed < MIN_PENALTY_KEEP ? 0 : decayed
  }
  rec.lastAt = now
}

function updateStat(rec, cls, now, cfg) {
  decayPenalty(rec, now, cfg)
  if (cls.kind === 'ok') {
    rec.penalty *= 0.4
    if (rec.penalty < MIN_PENALTY_KEEP) rec.penalty = 0
    if (rec.penalty < PENALTY_ACTIVATE) rec.penalized = false
    if (cls.ttft != null && cls.ttft > 0) {
      rec.ewmaTtft =
        rec.ewmaTtft == null ? cls.ttft : rec.ewmaTtft * (1 - TTFT_ALPHA) + cls.ttft * TTFT_ALPHA
    }
    if (cls.tps != null && cls.tps > 0) {
      rec.ewmaTps =
        rec.ewmaTps == null ? cls.tps : rec.ewmaTps * (1 - TPS_ALPHA) + cls.tps * TPS_ALPHA
    }
  } else if (cls.kind === 'fail' || cls.kind === 'empty' || cls.kind === 'exhausted') {
    rec.penalty = Math.min(MAX_PENALTY, rec.penalty + cls.delta)
    if (!rec.penalized && rec.penalty >= PENALTY_ACTIVATE * 1.5) {
      rec.penalized = true
      console.log(`auto-health: penalized ${rec.key} (${cls.reason}, penalty=${rec.penalty.toFixed(2)})`)
    }
  }
  rec.lastAt = now
}

function evaluateSeat(rec, now, cfg) {
  decayPenalty(rec, now, cfg)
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

function weightedShuffle(items) {
  const remain = items.slice()
  const out = []
  let total = 0
  for (let i = 0; i < remain.length; i++) total += remain[i].w
  while (remain.length) {
    let r = Math.random() * total
    let pick = remain.length - 1
    for (let k = 0; k < remain.length; k++) {
      r -= remain[k].w
      if (r <= 0) {
        pick = k
        break
      }
    }
    const chosen = remain[pick]
    out.push(chosen.i)
    total -= chosen.w
    const last = remain.pop()
    if (pick < remain.length) remain[pick] = last
  }
  return out
}

// ---------- Circuit breaker ----------

function circuitCooldownFor(trips, cfg) {
  return Math.min(MAX_CIRCUIT_COOLDOWN_MS, cfg.circuitCooldownMs * Math.pow(2, trips - 1))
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
  c.probeStartedAt = 0
  c.probeUntil = 0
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
      probeStartedAt: 0,
      probeUntil: 0,
      lastProbeFrom: 0,
      lastProbeUntil: 0,
      promoteCount: 0,
      lastPromoteAt: 0,
      emptyProbes: 0,
      lastFailAt: 0,
      reason: '',
    }
    rec.circuit = c
  }

  // `rowTime` is the request start time. A row that started before the current trip or probe
  // belongs to an older request: it must neither decide the in-flight probe's outcome nor add a
  // trip. Duplicate reports of one failure (which may classify differently, e.g. auth-401 then
  // upstream-500) therefore never extend the backoff of a seat that is already benched.
  const gate = Math.max(c.openedAt, c.probeStartedAt)
  if (gate > 0 && rowTime < gate - PROBE_START_SLACK_MS) return

  if (c.probeStartedAt > 0) {
    // Only a request started inside the probe window may decide the probe; one that started
    // before it (an older request) or after the window closed is a different request.
    const verdict = probeRowVerdict(c.probeStartedAt, c.probeUntil, rowTime)
    if (verdict === 'match') tripCircuit(rec, c, reason, now, cfg, true)
    return
  }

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
    c.reason = reason
  }
}

// No usage row started inside the probe window: the seat was never tried (session affinity kept
// the requests on another seat) or it never answered. Nothing was learned about its health, so the
// backoff does not grow: it is re-benched at the base cooldown and promoted again after that.
function expireCircuitProbe(rec, c, now, cfg) {
  if (!(c.probeStartedAt > 0) || now <= c.probeUntil) return
  c.emptyProbes++
  console.log(`auto-health: circuit probe timeout ${rec.key}`)
  tripCircuit(rec, c, 'probe-timeout', now, cfg, false, cfg.circuitCooldownMs)
}

// ---------- Exhaustion state ----------

function expireExhaustedProbe(rec, ex, now, cfg) {
  if (!(ex.probeStartedAt > 0) || now <= ex.probeUntil) return
  ex.probeStartedAt = 0
  ex.probeUntil = 0
  // A window with no row was never tried: it re-arms at the same level, it does not back off.
  ex.until = now + (ex.source === 'quota' ? balanceCooldownFor(ex.balanceTries || 0, cfg) : cfg.probeCooldownMs)
  ex.reason = 'probe-timeout'
  console.log(`auto-health: exhausted probe timeout ${rec.key}`)
}

function balanceCooldownFor(tries, cfg) {
  return Math.min(MAX_BALANCE_PROBE_MS, cfg.balanceProbeMs * Math.pow(2, Math.max(0, tries)))
}

function probeRowVerdict(probeStartedAt, probeUntil, rowTime) {
  if (!(probeStartedAt > 0)) return 'none'
  if (rowTime < probeStartedAt - PROBE_START_SLACK_MS) return 'other'
  if (rowTime > probeUntil) return 'other'
  return 'match'
}

// Host-reported quota (seat.known/used/resting/soon). Returns true when the host says the seat
// must be evicted (authoritative; cleared only when the host reports fresh quota or stops resting
// the seat). `until` is when the seat is next re-checked with one real request: the host's own
// renewal time when that is nearer, but never later than the balance-probe wait, so a seat that was
// reset or recharged comes back in minutes instead of days.
function syncHostQuota(rec, seat, now, cfg) {
  const known = seat.known === true
  const used = Number(seat.used)
  const resting = seat.resting === true
  const soonMs = maxSoonMs(seat.soon)
  const cap = now + cfg.balanceProbeMs
  const until = soonMs > now ? Math.min(soonMs, cap) : cap

  if (known && Number.isFinite(used)) {
    if (resting || used >= cfg.exhaustedThreshold) {
      const prev = rec.exhausted
      const reason = resting ? 'resting' : 'quota-exhausted'
      if (prev && prev.source === 'quota') {
        // Its balance probe passed: the seat serves while the host's polled reading catches up.
        if (probePassed(rec, now, cfg)) return false
        if (prev.probePassedAt > 0) {
          // The grace is over and the host still says out of quota: bench it again.
          prev.probePassedAt = 0
          prev.until = now + balanceCooldownFor(prev.balanceTries || 0, cfg)
          console.log(`auto-health: evicted ${rec.key} (${reason}, used=${used})`)
          return true
        }
        // The same eviction, whatever the host calls it: keep its probe and backoff state.
        if (prev.reason !== reason) {
          prev.reason = reason
          console.log(`auto-health: evicted ${rec.key} (${reason}, used=${used})`)
        }
        return true
      }
      rec.exhausted = newHostQuotaRecord(reason, now, until)
      console.log(`auto-health: evicted ${rec.key} (${reason}, used=${used})`)
      return true
    }
    if (rec.exhausted) clearExhausted(rec, 'credits-restored')
    return false
  }

  if (resting) {
    const prev = rec.exhausted
    if (prev && prev.source === 'quota') {
      if (probePassed(rec, now, cfg)) return false
      if (prev.probePassedAt > 0) {
        prev.probePassedAt = 0
        prev.until = now + balanceCooldownFor(prev.balanceTries || 0, cfg)
        console.log(`auto-health: evicted ${rec.key} (resting)`)
        return true
      }
      if (prev.reason !== 'resting') {
        prev.reason = 'resting'
        console.log(`auto-health: evicted ${rec.key} (resting)`)
      }
      return true
    }
    rec.exhausted = newHostQuotaRecord('resting', now, until)
    console.log(`auto-health: evicted ${rec.key} (resting)`)
    return true
  }

  // The host neither rests the seat nor has a reading for it: its own reason to keep the seat out
  // is gone, so a quota-sourced eviction must not hold the seat on a stale backoff.
  if (rec.exhausted && rec.exhausted.source === 'quota') clearExhausted(rec, 'host-unrested')
  return false
}

function newHostQuotaRecord(reason, now, until) {
  return {
    source: 'quota',
    reason,
    since: now,
    until,
    balanceTries: 0,
    probePassedAt: 0,
    probeStartedAt: 0,
    probeUntil: 0,
    lastProbeFrom: 0,
    lastProbeUntil: 0,
    promoteCount: 0,
    lastPromoteAt: 0,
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
    if (!probe) continue
    if (probe === rec.circuit && !(probe.openUntil > 0 && now >= probe.openUntil)) continue
    probe.probeStartedAt = now
    probe.probeUntil = probeUntil
    probe.lastProbeFrom = now
    probe.lastProbeUntil = probeUntil
    probe.promoteCount = 1 // the probe decision itself is the window's first promotion
    probe.lastPromoteAt = now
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

function maybeRestoreOnSuccess(rec, rowTime, now, cfg) {
  const ex = rec.exhausted
  if (ex) {
    const probing = ex.probeStartedAt > 0
    const verdict = probing
      ? probeRowVerdict(ex.probeStartedAt, ex.probeUntil, rowTime)
      : probeRowVerdict(ex.lastProbeFrom, ex.lastProbeUntil, rowTime)
    if (verdict === 'match') {
      // 'probe 200': the window's own answer. 'late-probe-200': it landed after the window closed,
      // which is still this seat's answer.
      const how = probing ? 'probe 200' : 'late-probe-200'
      if (ex.source === 'quota') {
        // The host's quota reading is polled, not taken from this reply: remember that the seat just
        // answered and let it serve through a grace window instead of being evicted again on the
        // stale reading at the next routing decision.
        ex.probePassedAt = now
        ex.probeStartedAt = 0
        ex.probeUntil = 0
        ex.until = 0
      } else {
        rec.exhausted = null
      }
      console.log(`auto-health: restored ${rec.key} (${how})`)
    } else if (!probing && ex.until > 0 && now >= ex.until && rowTime >= ex.since) {
      // A success after the cooldown ran out clears an error-sourced record. A host-quota record in
      // balance grace (its `until` is 0) keeps serving: only the host's own reading may end it.
      rec.exhausted = null
      console.log(`auto-health: restored ${rec.key} (recovered 200)`)
    }
  }
  const c = rec.circuit
  if (c) {
    if (c.probeStartedAt > 0) {
      if (probeRowVerdict(c.probeStartedAt, c.probeUntil, rowTime) === 'match') {
        rec.circuit = null
        console.log(`auto-health: circuit closed ${rec.key} (probe 200)`)
      }
    } else if (probeRowVerdict(c.lastProbeFrom, c.lastProbeUntil, rowTime) === 'match') {
      // A probe that timed out answering 200 late still closes the circuit (its trips reset with
      // the record), rather than leaving a healthy seat benched until its cooldown runs out.
      rec.circuit = null
      console.log(`auto-health: circuit closed ${rec.key} (late-probe-200)`)
    } else if (now >= c.openUntil && rowTime >= c.openedAt) {
      rec.circuit = null
      console.log(`auto-health: circuit closed ${rec.key} (recovered 200)`)
    }
  }
}

function handleExhaustedFailure(rec, cls, now, cfg, rowTime) {
  const until = Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now))
  const prev = rec.exhausted
  const cir = rec.circuit
  const wasProbing = !!(prev && prev.probeStartedAt > 0)
  const cirProbing = !!(cir && cir.probeStartedAt > 0)
  const exVerdict = wasProbing
    ? probeRowVerdict(prev.probeStartedAt, prev.probeUntil, rowTime)
    : 'none'
  const cirVerdict = cirProbing
    ? probeRowVerdict(cir.probeStartedAt, cir.probeUntil, rowTime)
    : 'none'
  // A 402 that belongs to another request must not decide an in-flight probe: not the
  // exhaustion probe's slot, and not the circuit probe's cooldown.
  if (wasProbing && exVerdict === 'other') return
  if (!wasProbing && cirProbing && cirVerdict === 'other') return
  if (prev && prev.source === 'quota') {
    // The host still says this seat is out of quota.
    if (wasProbing) {
      // Only the balance probe's own answer backs the next check off, instead of pinning it to the
      // host's renewal time.
      const tries = Math.min(4, (prev.balanceTries || 0) + 1)
      const cooldown = balanceCooldownFor(tries, cfg)
      prev.balanceTries = tries
      prev.until = now + cooldown
      prev.probeStartedAt = 0
      prev.probeUntil = 0
      console.log(
        `auto-health: balance probe failed ${rec.key} (${cls.reason}, next ${Math.round(cooldown / 60000)}m)`
      )
    } else if (prev.probePassedAt > 0) {
      // It was let back in on a passed balance probe and a real request failed the same way: the
      // grace is over and the host was right.
      prev.probePassedAt = 0
      prev.until = now + balanceCooldownFor(prev.balanceTries || 0, cfg)
      console.log(`auto-health: balance grace over ${rec.key} (${cls.reason})`)
    }
    // Any other 402 comes from a request that is not this record's probe (an older in-flight one, or
    // a concurrent one session affinity let through) and leaves the wait where it is.
    if (cirProbing && cirVerdict === 'match') tripCircuit(rec, cir, cls.reason, now, cfg, true)
    return
  }
  rec.exhausted = {
    source: 'error',
    reason: cls.reason,
    since: prev ? prev.since : now,
    until,
    probeStartedAt: 0,
    probeUntil: 0,
    lastProbeFrom: 0,
    lastProbeUntil: 0,
    promoteCount: 0,
    lastPromoteAt: 0,
  }
  if (!prev || prev.reason !== cls.reason || wasProbing) {
    console.log(`auto-health: exhausted ${rec.key} (${cls.reason}${wasProbing ? ', probe failed' : ''})`)
  }
  if (cirProbing && cirVerdict === 'match') {
    tripCircuit(rec, cir, cls.reason, now, cfg, true)
  }
}

function handleTransientFailure(rec, cls, now, cfg, rowTime) {
  const ex = rec.exhausted
  if (ex && ex.probeStartedAt > 0) {
    const verdict = probeRowVerdict(ex.probeStartedAt, ex.probeUntil, rowTime)
    if (verdict === 'match') {
      ex.probeStartedAt = 0
      ex.probeUntil = 0
      if (ex.source === 'quota') {
        const tries = Math.min(4, (ex.balanceTries || 0) + 1)
        const cooldown = balanceCooldownFor(tries, cfg)
        ex.balanceTries = tries
        ex.until = now + cooldown
        console.log(
          `auto-health: balance probe failed ${rec.key} (${cls.reason}, next ${Math.round(cooldown / 60000)}m)`
        )
      } else {
        ex.until = now + cfg.probeCooldownMs
        console.log(`auto-health: exhausted probe failed ${rec.key} (${cls.reason})`)
      }
    }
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
    const totalOut = Math.max(0, output) + Math.max(0, reasoning)
    if (totalOut <= 0) {
      return { kind: 'empty', delta: 0.8, ttft: null, tps: null, reason: 'empty-200', immediate: false }
    }
    const decodeMs = rawTtft > 0 ? ms - rawTtft : 0
    const tps =
      totalOut >= MIN_TPS_TOKENS && decodeMs >= MIN_TPS_DECODE_MS
        ? Math.min(MAX_SAMPLE_TPS, totalOut / (decodeMs / 1000))
        : null
    return { kind: 'ok', delta: 0, ttft, tps, reason: 'ok', immediate: false }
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

function maybePrune(now, cfg) {
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
  lastPruneAt = now
  for (const [lk, rec] of seatStates) {
    if (rec.exhausted || rec.circuit) continue
    decayPenalty(rec, now, cfg)
    if (rec.penalty === 0 && rec.ewmaTtft == null && rec.ewmaTps == null && now - rec.lastSeenAt > STALE_TTL_MS) {
      seatStates.delete(lk)
    }
  }
  for (const [lp, info] of providerSeats) {
    for (const [lk, s] of info.seats) {
      if (now - s.lastSeenAt > STALE_TTL_MS) info.seats.delete(lk)
    }
    if (info.seats.size === 0) providerSeats.delete(lp)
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
  const seatKey = resolveUsageSeatKey(row)
  if (!seatKey) return

  const rec = getSeatState(seatKey, now)
  const rawTime = Number(row.time)
  const rowTime = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : now

  updateStat(rec, cls, now, cfg)

  if (cls.kind === 'ok') {
    maybeRestoreOnSuccess(rec, rowTime, now, cfg)
  } else if (cls.kind === 'exhausted') {
    handleExhaustedFailure(rec, cls, now, cfg, rowTime)
  } else {
    handleTransientFailure(rec, cls, now, cfg, rowTime)
  }

  maybePrune(now, cfg)
}

// ---------- Hook: strategies['weight-health'] (shared strategy runtime) ----------

export const strategies = {
  'weight-health': (pool, seats, options) => {
    if (!Array.isArray(seats) || seats.length === 0) return []
    const cfg = resolveConfig(options)
    const now = nowMs()
    registerSeats(seats, now)
    maybePrune(now, cfg)

    const active = []
    const waiting = [] // a half-open probe is in flight and this call leaves it waiting
    const reprobing = [] // a probe in flight that is put back at the front of this order
    const probeCandidates = [] // cooldown elapsed, ready for the single half-open probe
    const readyWaiting = [] // also due, but not chosen for the single probe slot
    const blockedCooling = [] // circuit cooling or error-exhausted cooling
    const blockedHost = [] // host-reported quota exhausted / resting

    for (let i = 0; i < seats.length; i++) {
      const seat = seats[i] || {}
      const parsed = parseSeatKey(seat.key)
      if (!parsed) {
        // Never let an unknown seat shape break the permutation contract.
        active.push({ i, seat, ev: { penalty: 0, speedFactor: 1 } })
        continue
      }
      const rec = getSeatState(parsed.key, now)

      if (syncHostQuota(rec, seat, now, cfg)) {
        // Host quota is authoritative, so the seat stays demoted; but once its balance probe is due
        // it gets one real request, which is what notices a recharge or a reset early.
        const ex = rec.exhausted
        expireExhaustedProbe(rec, ex, now, cfg)
        if (ex.probeStartedAt > 0) {
          if (repromoteProbe(rec, now, cfg)) reprobing.push({ i, due: ex.probeUntil })
          else waiting.push({ i, due: ex.probeUntil })
          continue
        }
        if (now >= ex.until) {
          probeCandidates.push({ i, due: ex.until })
          continue
        }
        blockedHost.push({ i, due: ex.until })
        continue
      }

      if (rec.exhausted) expireExhaustedProbe(rec, rec.exhausted, now, cfg)
      if (rec.circuit) expireCircuitProbe(rec, rec.circuit, now, cfg)
      if (probePassed(rec, now, cfg)) {
        // The host's last reading still says out of quota, but this seat answered its balance probe:
        // let it compete with the healthy seats while the reading catches up.
        active.push({ i, seat, ev: evaluateSeat(rec, now, cfg) })
        continue
      }

      const hasEx = !!rec.exhausted
      // A circuit record only benches a seat once it has actually tripped. Below the threshold
      // (fails counted, openUntil still 0) the seat is healthy and must stay in the active pool
      // instead of being promoted as a probe candidate.
      const hasCir = !!(rec.circuit && rec.circuit.openUntil > 0)
      if (!hasEx && !hasCir) {
        active.push({ i, seat, ev: evaluateSeat(rec, now, cfg) })
        continue
      }

      const exProbing = hasEx && rec.exhausted.probeStartedAt > 0
      const cirProbing = hasCir && rec.circuit.probeStartedAt > 0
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

      let blockedDue = 0
      let isBlocked = false
      if (hasEx && now < rec.exhausted.until) {
        isBlocked = true
        blockedDue = Math.max(blockedDue, rec.exhausted.until)
      }
      if (hasCir && now < rec.circuit.openUntil) {
        isBlocked = true
        blockedDue = Math.max(blockedDue, rec.circuit.openUntil)
      }
      if (isBlocked) {
        blockedCooling.push({ i, due: blockedDue })
        continue
      }

      let due = 0
      if (hasEx) due = Math.max(due, rec.exhausted.until)
      if (hasCir) due = Math.max(due, rec.circuit.openUntil)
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

    readyWaiting.push(...probeCandidates)

    let minPenalty = Infinity
    for (const item of active) {
      if (item.ev.penalty < minPenalty) minPenalty = item.ev.penalty
    }
    if (!Number.isFinite(minPenalty)) minPenalty = 0

    const weightedActive = active.map(({ i, seat, ev }) => {
      const baseWeight = Math.max(0.01, Number(seat && seat.weight) || 1)
      const relPen = Math.max(0, ev.penalty - minPenalty)
      const effectivePen = relPen >= PENALTY_ACTIVATE ? relPen : 0
      const healthFactor = effectivePen > 0 ? Math.pow(2.2, -effectivePen) : 1.0
      return {
        i,
        w: Math.max(1e-6, baseWeight * ev.speedFactor * healthFactor),
      }
    })

    const order = []
    if (chosen) order.push(chosen.i)
    for (const w of reprobing) order.push(w.i)
    if (cfg.orderMode === ORDER_MODE_ACCOUNT) {
      // Account-order mode: the healthy tier keeps the configured seat order. Health still decides
      // membership of the tier (demoted seats live in the tiers below), but seat weight, TTFT and
      // decode TPS never reorder the healthy seats.
      active.sort((a, b) => a.i - b.i)
      for (const it of active) order.push(it.i)
    } else {
      order.push(...weightedShuffle(weightedActive))
    }
    for (const w of waiting) order.push(w.i)
    readyWaiting.sort((a, b) => a.due - b.due || a.i - b.i)
    for (const w of readyWaiting) order.push(w.i)
    for (const b of blockedCooling) order.push(b.i)
    for (const b of blockedHost) order.push(b.i)
    return order
  },
}
