// auto-health.middleware.js — Auto Health routing & quota-eviction middleware for Magpie AI Gateway
//
// Core capabilities:
// 1. Auto-evict zero-balance / zero-credit / exhausted accounts (scoped to groups using auto-health/weight-health):
//    - Channel A (live quota): seat.known && seat.used >= exhaustedThreshold or seat.resting -> skip via onAccount;
//      automatically restored once Magpie refreshes new credits (used drops below threshold) or reset time passes.
//    - Channel B (error detection): onResponse / onUsage catches HTTP 402 or quota/balance exhaustion errors -> skip;
//      performs a single half-open probe after probeCooldownMin or next 00:05 UTC+8, restoring immediately on 200.
//    - Fail Fast when every candidate account in the group is exhausted.
// 2. Exact provider + provider/model two-level isolation (prevents substring cross-penalty such as workbuddy -> workbuddy-ai).
// 3. Severity-graded fault scoring + exponential time decay + fast 200 recovery + EWMA TTFT speed weighting + relative normalization.

const DEFAULT_EXHAUSTED_THRESHOLD = 99.5
const DEFAULT_PROBE_COOLDOWN_MS = 60 * 60 * 1000
const DEFAULT_HALF_LIFE_MS = 3 * 60 * 1000
const DEFAULT_TTFT_BASE_MS = 4000

const SHORT_CANCEL_MS = 2500
const MAX_PENALTY = 10
const MIN_PENALTY_KEEP = 0.05
const PENALTY_ACTIVATE = 0.8
const TTFT_ALPHA = 0.25
const STALE_TTL_MS = 30 * 60 * 1000
const MANAGED_TTL_MS = 10 * 60 * 1000
const PROBE_INFLIGHT_MS = 90 * 1000

const EXHAUSTED_BODY_RE = new RegExp(
  [
    'insufficient[_\\s-]?(quota|balance|credit|credits|fund|funds)',
    'out\\s+of\\s+(credits?|quota)',
    'no\\s+(available\\s+)?(credits?|balance|quota)',
    'quota[\\s_-]*(exceeded|exhausted|depleted|reached|limit)',
    'credit[s]?[\\s_-]*(exhausted|depleted|insufficient|zero|empty)',
    'balance[\\s_-]*(is\\s+)?(insufficient|zero|empty|too\\s+low|exhausted)',
    'exceeded\\s+your\\s+current\\s+quota',
    'billing[\\s_-]*(hard\\s+limit|limit|not\\s+active)',
    'arrearage',
    'overdue\\s+payment',
    '余额不足',
    '积分不足',
    '无可用积分',
    '积分已用完',
    '积分耗尽',
    '额度不足',
    '额度已耗尽',
    '额度用尽',
    '配额已用完',
    '配额耗尽',
    '账户欠费',
  ].join('|'),
  'i'
)

// key -> { penalty, lastAt, ewmaTtft, penalized }
const modelStats = new Map()
const providerStats = new Map()

// Track only members & accounts managed by the weight-health strategy
const managedMembers = new Map()
const managedProviders = new Map()
const managedRefs = new Map()

// key ("ref:<ref>" | "mem:<provider/model>" | "prov:<provider>") ->
// { source: 'quota' | 'error', reason, since, until, probingUntil, label }
const exhaustedMap = new Map()

const cfg = {
  exhaustedThreshold: DEFAULT_EXHAUSTED_THRESHOLD,
  probeCooldownMs: DEFAULT_PROBE_COOLDOWN_MS,
  halfLifeMs: DEFAULT_HALF_LIFE_MS,
  ttftBaseMs: DEFAULT_TTFT_BASE_MS,
}

function applyOptions(options) {
  if (!options || typeof options !== 'object') return
  const th = Number(options.exhaustedThreshold)
  if (Number.isFinite(th) && th > 0 && th <= 100) cfg.exhaustedThreshold = th
  const cdMin = Number(options.probeCooldownMin)
  if (Number.isFinite(cdMin) && cdMin >= 1) cfg.probeCooldownMs = cdMin * 60 * 1000
  const hlMin = Number(options.halfLifeMin)
  if (Number.isFinite(hlMin) && hlMin > 0) cfg.halfLifeMs = hlMin * 60 * 1000
  const hlMs = Number(options.halfLifeMs)
  if (Number.isFinite(hlMs) && hlMs > 0) cfg.halfLifeMs = hlMs
  const ttft = Number(options.ttftBaseMs)
  if (Number.isFinite(ttft) && ttft >= 200) cfg.ttftBaseMs = ttft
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

// ---------- Health decay helpers ----------
function getDecayed(map, key, now, halfLifeMs) {
  const s = map.get(key)
  if (!s) return null
  const dt = Math.max(0, now - s.lastAt)
  if (dt > STALE_TTL_MS) {
    map.delete(key)
    return null
  }
  const decayed = s.penalty * Math.pow(0.5, dt / halfLifeMs)
  s.penalty = decayed < MIN_PENALTY_KEEP ? 0 : decayed
  s.lastAt = now
  return s
}

function pruneMap(map, now, halfLifeMs) {
  for (const key of map.keys()) {
    const s = getDecayed(map, key, now, halfLifeMs)
    if (s && s.penalty === 0 && s.ewmaTtft == null) map.delete(key)
  }
}

function ensureStat(map, key, now, halfLifeMs) {
  let s = getDecayed(map, key, now, halfLifeMs)
  if (!s) {
    s = { penalty: 0, lastAt: now, ewmaTtft: null, penalized: false }
    map.set(key, s)
  }
  return s
}

// ---------- Strict seat / account parsing ----------
function parseSeat(seat) {
  const rawKey = String((seat && seat.key) || '').trim()
  const accObj = seat && typeof seat.account === 'object' ? seat.account : null
  const ref = String((accObj && accObj.ref) || (seat && seat.ref) || '').trim()
  const accProvider = String((accObj && accObj.provider) || (seat && seat.provider) || '').trim()
  const rawModel = String((accObj && accObj.model) || (seat && seat.model) || '').trim()

  let provider = accProvider
  let memberKey = ''

  if (rawKey) {
    const cleaned = rawKey.split('@')[0].trim()
    const slashIdx = cleaned.indexOf('/')
    if (slashIdx > 0) {
      if (!provider) provider = cleaned.slice(0, slashIdx)
      memberKey = `${provider}/${cleaned.slice(slashIdx + 1)}`
    } else {
      const colonIdx = cleaned.indexOf(':')
      if (!provider) provider = colonIdx > 0 ? cleaned.slice(0, colonIdx) : cleaned
    }
  }

  if (!memberKey && provider && rawModel) {
    memberKey = `${provider}/${rawModel}`
  }

  return { provider, memberKey, ref, rawKey }
}

function exhaustKeyOf(ref, memberKey, provider) {
  if (ref) return `ref:${ref}`
  if (memberKey) return `mem:${memberKey}`
  if (provider) return `prov:${provider}`
  return ''
}

function markManaged(provider, memberKey, ref, now) {
  if (memberKey) managedMembers.set(memberKey, now)
  if (provider) managedProviders.set(provider, now)
  if (ref) managedRefs.set(ref, { lastSeenAt: now, provider, memberKey })
}

function isManaged(ref, memberKey, provider, now) {
  if (ref) {
    const info = managedRefs.get(ref)
    if (info && now - info.lastSeenAt <= MANAGED_TTL_MS) return true
  }
  if (memberKey) {
    const ts = managedMembers.get(memberKey)
    if (ts && now - ts <= MANAGED_TTL_MS) return true
  }
  if (!memberKey && provider) {
    const ts = managedProviders.get(provider)
    if (ts && now - ts <= MANAGED_TTL_MS) return true
  }
  return false
}

// ---------- Exhaustion state management ----------
function markExhausted(key, { source, reason, until, label }, now) {
  if (!key) return
  const prev = exhaustedMap.get(key)
  const nextUntil = until || Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now))
  exhaustedMap.set(key, {
    source,
    reason,
    since: prev ? prev.since : now,
    until: nextUntil,
    probingUntil: 0,
    label: label || key,
  })
  if (!prev || prev.reason !== reason) {
    const mins = Math.max(1, Math.round((nextUntil - now) / 60000))
    console.log(`auto-health: evicted ${label || key} (${reason}, next check ~${mins}m)`)
  }
}

function clearExhausted(key, why) {
  if (!key) return
  const prev = exhaustedMap.get(key)
  if (!prev) return
  exhaustedMap.delete(key)
  console.log(`auto-health: restored ${prev.label} (${why})`)
}

function checkSeatQuota(seat, now) {
  const { provider, memberKey, ref, rawKey } = parseSeat(seat)
  const exKey = exhaustKeyOf(ref, memberKey, provider)
  const label = memberKey || rawKey || provider || ref

  const known = Boolean(seat && seat.known)
  const used = Number(seat && seat.used)
  const resting = Boolean(seat && seat.resting)
  const soonMs = normalizeSoonMs(seat && seat.soon)

  if (known && Number.isFinite(used)) {
    const isOut = resting || used >= cfg.exhaustedThreshold
    if (isOut) {
      const until = soonMs > now ? soonMs : now + cfg.probeCooldownMs
      markExhausted(
        exKey,
        {
          source: 'quota',
          reason: resting ? 'resting' : `quota-used-${used.toFixed(1)}%`,
          until,
          label,
        },
        now
      )
      return true
    }

    if (exhaustedMap.has(exKey)) {
      clearExhausted(exKey, `credits-restored used=${used.toFixed(1)}%`)
    }
    return false
  }

  if (resting) {
    const until = soonMs > now ? soonMs : now + cfg.probeCooldownMs
    markExhausted(exKey, { source: 'quota', reason: 'resting', until, label }, now)
    return true
  }

  const rec = exhaustedMap.get(exKey)
  if (!rec) return false
  return now < rec.until
}

function bodyToText(body) {
  if (body == null) return ''
  if (typeof body === 'string') return body
  try {
    return JSON.stringify(body)
  } catch {
    return String(body)
  }
}

function detectExhaustedResponse(status, body) {
  const code = Number(status)
  if (code === 402) return 'http-402-payment-required'
  if (code === 200 || !Number.isFinite(code)) return null
  if (code !== 400 && code !== 403 && code !== 429 && code < 500) return null
  const text = bodyToText(body)
  if (!text) return null
  const m = text.match(EXHAUSTED_BODY_RE)
  return m ? `err-${code}:${m[0].slice(0, 32)}` : null
}

// ---------- Hook 1: onAccount (pre-request eviction) ----------
export function onAccount(account, ctx) {
  applyOptions(ctx && ctx.options)
  if (!account || typeof account !== 'object') return

  const now = nowMs()
  const ref = String(account.ref || '').trim()
  const provider = String(account.provider || (ctx && ctx.provider) || '').trim()
  const model = String(account.model || (ctx && ctx.model) || '').trim()
  const memberKey = provider && model ? `${provider}/${model}` : ''

  if (!isManaged(ref, memberKey, provider, now)) return

  if (account.known && Number.isFinite(Number(account.used))) {
    const used = Number(account.used)
    const resting = Boolean(account.resting)
    const exKey = exhaustKeyOf(ref, memberKey, provider)
    const soonMs = normalizeSoonMs(account.soon || account.resetsAt)
    if (resting || used >= cfg.exhaustedThreshold) {
      markExhausted(
        exKey,
        {
          source: 'quota',
          reason: resting ? 'resting' : `quota-used-${used.toFixed(1)}%`,
          until: soonMs > now ? soonMs : now + cfg.probeCooldownMs,
          label: memberKey || provider || ref,
        },
        now
      )
      return { skip: true }
    }
    if (exhaustedMap.has(exKey)) {
      clearExhausted(exKey, `credits-restored used=${used.toFixed(1)}%`)
    }
    return
  }

  const candidates = []
  if (ref) candidates.push(`ref:${ref}`)
  if (memberKey) candidates.push(`mem:${memberKey}`)

  for (const key of candidates) {
    const rec = exhaustedMap.get(key)
    if (!rec) continue

    if (now < rec.until) return { skip: true }
    if (now < rec.probingUntil) return { skip: true }

    rec.probingUntil = now + PROBE_INFLIGHT_MS
    const tag = rec.source === 'quota' ? 'after reset' : 'cooldown elapsed'
    console.log(`auto-health: half-open probe ${rec.label} (${tag})`)
    return
  }
}

// ---------- Hook 2: onResponse (error-based exhaustion detection) ----------
export function onResponse(body, ctx) {
  applyOptions(ctx && ctx.options)
  if (!ctx || typeof ctx !== 'object') return

  const now = nowMs()
  const acc = ctx.account && typeof ctx.account === 'object' ? ctx.account : null
  const ref = String((acc && acc.ref) || '').trim()
  const provider = String((acc && acc.provider) || ctx.provider || '').trim()
  const model = String((acc && acc.model) || ctx.model || '').trim()
  const memberKey = provider && model ? `${provider}/${model}` : ''

  if (!isManaged(ref, memberKey, provider, now)) return

  const reason = detectExhaustedResponse(ctx.status, body)
  if (!reason) return

  const exKey = exhaustKeyOf(ref, memberKey, provider)
  const label = memberKey || provider || ref
  markExhausted(
    exKey,
    {
      source: 'error',
      reason,
      until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
      label,
    },
    now
  )
}

// ---------- Hook 3: onUsage (health scoring + probe recovery) ----------
function classifyUsage(row) {
  const status = Number(row.status)
  const ms = Number(row.ms) || 0
  const out = Number(row.out) || 0
  const reasoning = Number(row.reasoning) || 0
  const ttft = Number(row.ttft_ms) > 0 ? Number(row.ttft_ms) : (ms > 0 ? ms : null)

  if (status === 200) {
    if (out === 0 && reasoning === 0) {
      return { kind: 'empty', delta: 0.8, ttft: null, reason: 'empty-200' }
    }
    return { kind: 'ok', delta: 0, ttft, reason: 'ok' }
  }

  if (status === 402) {
    return { kind: 'exhausted', delta: 3.0, ttft: null, reason: 'http-402-payment-required' }
  }

  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'ignore', delta: 0, ttft: null, reason: `client-${status}` }
  }

  if (status === 499) {
    if (ms > 0 && ms < SHORT_CANCEL_MS) {
      return { kind: 'ignore', delta: 0, ttft: null, reason: 'short-cancel' }
    }
    const delta = out === 0 ? 1.6 : 1.0
    return { kind: 'fail', delta, ttft: null, reason: out === 0 ? 'stall-499' : 'stream-drop-499' }
  }

  if (status === 401 || status === 403) {
    return { kind: 'fail', delta: 2.5, ttft: null, reason: `auth-${status}` }
  }

  if (status === 429) {
    return { kind: 'fail', delta: 1.8, ttft: null, reason: 'rate-limit-429' }
  }

  if (!Number.isFinite(status) || status === 0 || status >= 500) {
    return { kind: 'fail', delta: 2.0, ttft: null, reason: `upstream-${status || 0}` }
  }

  return { kind: 'fail', delta: 1.0, ttft: null, reason: `http-${status}` }
}

function updateStat(map, key, cls, scale, now, halfLifeMs, logLabel) {
  const s = ensureStat(map, key, now, halfLifeMs)
  if (cls.kind === 'ok') {
    if (s.penalty > 0) {
      s.penalty = s.penalty * 0.4
      if (s.penalty < MIN_PENALTY_KEEP) s.penalty = 0
      if (s.penalized && s.penalty < PENALTY_ACTIVATE) {
        s.penalized = false
        if (logLabel) console.log(`auto-health: ${logLabel} recovered`)
      }
    }
    if (cls.ttft != null) {
      s.ewmaTtft = s.ewmaTtft == null
        ? cls.ttft
        : s.ewmaTtft * (1 - TTFT_ALPHA) + cls.ttft * TTFT_ALPHA
    }
    return
  }

  if (cls.kind === 'fail' || cls.kind === 'empty' || cls.kind === 'exhausted') {
    s.penalty = Math.min(MAX_PENALTY, s.penalty + cls.delta * scale)
    if (!s.penalized && s.penalty >= PENALTY_ACTIVATE * 1.5) {
      s.penalized = true
      if (logLabel) {
        console.log(`auto-health: ${logLabel} penalized (${cls.reason}, score=${s.penalty.toFixed(2)})`)
      }
    }
  }
}

export function onUsage(row, options) {
  applyOptions(options)
  if (!row || typeof row !== 'object') return
  const provider = String(row.provider || '').trim()
  if (!provider) return

  const cls = classifyUsage(row)
  if (cls.kind === 'ignore') return

  const now = nowMs()
  const model = String(row.model || row.served || '').trim()
  const memberKey = model ? `${provider}/${model}` : ''
  const ref = String((row.account && typeof row.account === 'object' ? row.account.ref : '') || '').trim()

  if (cls.kind === 'exhausted' && isManaged(ref, memberKey, provider, now)) {
    const exKey = exhaustKeyOf(ref, memberKey, provider)
    markExhausted(
      exKey,
      {
        source: 'error',
        reason: cls.reason,
        until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
        label: memberKey || provider,
      },
      now
    )
  }

  if (cls.kind === 'ok') {
    if (ref) clearExhausted(`ref:${ref}`, 'probe-200-ok')
    if (memberKey) clearExhausted(`mem:${memberKey}`, 'probe-200-ok')
    if (memberKey) {
      for (const [r, info] of managedRefs) {
        if (info.memberKey === memberKey) {
          const rec = exhaustedMap.get(`ref:${r}`)
          if (rec && rec.probingUntil >= now) {
            clearExhausted(`ref:${r}`, 'probe-200-ok')
          }
        }
      }
    }
  }

  if (memberKey) {
    updateStat(modelStats, memberKey, cls, 1.0, now, cfg.halfLifeMs, memberKey)
    updateStat(providerStats, provider, cls, cls.kind === 'ok' ? 1.0 : 0.45, now, cfg.halfLifeMs, null)
  } else {
    updateStat(providerStats, provider, cls, 1.0, now, cfg.halfLifeMs, provider)
  }

  if (modelStats.size + providerStats.size > 128) {
    pruneMap(modelStats, now, cfg.halfLifeMs)
    pruneMap(providerStats, now, cfg.halfLifeMs)
  }
}

// ---------- Routing strategy: weight-health ----------
function evaluateSeat(seat, now) {
  const { provider, memberKey } = parseSeat(seat)
  const mStat = memberKey ? getDecayed(modelStats, memberKey, now, cfg.halfLifeMs) : null
  const pStat = provider ? getDecayed(providerStats, provider, now, cfg.halfLifeMs) : null

  const mPen = mStat ? mStat.penalty : 0
  const pPen = pStat ? pStat.penalty : 0
  const penalty = Math.max(mPen, pPen * 0.85)

  const ttft = (mStat && mStat.ewmaTtft != null) ? mStat.ewmaTtft : (pStat ? pStat.ewmaTtft : null)
  let speedFactor = 1.0
  if (ttft != null && ttft > 0) {
    const raw = Math.sqrt(cfg.ttftBaseMs / ttft)
    speedFactor = Math.max(0.65, Math.min(1.25, raw))
  }

  return { penalty, speedFactor }
}

function weightedShuffle(items) {
  const remain = items.slice()
  const out = []
  while (remain.length) {
    const total = remain.reduce((t, r) => t + r.w, 0)
    let r = Math.random() * total
    let pick = remain.length - 1
    for (let k = 0; k < remain.length; k++) {
      r -= remain[k].w
      if (r <= 0) { pick = k; break }
    }
    out.push(remain[pick].i)
    remain.splice(pick, 1)
  }
  return out
}

export const strategies = {
  'weight-health': (pool, seats, options) => {
    applyOptions(options)
    if (!Array.isArray(seats) || !seats.length) return []

    const now = nowMs()
    const active = []
    const evicted = []

    for (let i = 0; i < seats.length; i++) {
      const seat = seats[i]
      const { provider, memberKey, ref } = parseSeat(seat)
      markManaged(provider, memberKey, ref, now)

      if (checkSeatQuota(seat, now)) {
        evicted.push(i)
      } else {
        active.push({ i, seat, ev: evaluateSeat(seat, now) })
      }
    }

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

    return [...weightedShuffle(weightedActive), ...evicted]
  },
}
