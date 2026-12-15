// auto-health.middleware.js — Auto Health routing & quota-eviction middleware for Magpie AI Gateway
//
// Core capabilities:
// 1. Auto-evict zero-balance / zero-credit / exhausted accounts (scoped to groups using auto-health/weight-health):
//    - Channel A (live quota): seat.known && seat.used >= exhaustedThreshold or seat.resting -> skip via onAccount & deprioritize in strategy;
//      automatically restored once Magpie refreshes new credits (used drops below threshold) or reset time passes.
//    - Channel B (error detection): onResponse / onEvent / onUsage catches HTTP 402 or quota/balance exhaustion errors -> skip;
//      performs a single half-open probe after probeCooldownMin or next 00:05 UTC+8, restoring immediately on 200.
//    - Fail Fast when every candidate account in the group is exhausted.
// 2. Fast-failover circuit breaker:
//    - Deterministic auth failures (401/403) trip immediately (1st fail) to avoid sending a second request to a dead key/account.
//    - Transient faults (stalls/5xx/429/empty-200) trip after circuitThreshold consecutive failures, breaking session affinity,
//      then run a single half-open probe after cooldown with exponential backoff until 200 recovery.
// 3. Exact provider + provider/model two-level isolation (prevents substring cross-penalty such as workbuddy -> workbuddy-ai).
// 4. Severity-graded fault scoring + exponential time decay + fast 200 recovery + EWMA TTFT speed weighting (camelCase ttftMs & snake_case ttft_ms) + latency guard.

const DEFAULT_EXHAUSTED_THRESHOLD = 99.5
const DEFAULT_PROBE_COOLDOWN_MS = 60 * 60 * 1000
const DEFAULT_HALF_LIFE_MS = 3 * 60 * 1000
const DEFAULT_TTFT_BASE_MS = 4000
const DEFAULT_CIRCUIT_THRESHOLD = 2
const DEFAULT_CIRCUIT_COOLDOWN_MS = 3 * 60 * 1000
const MAX_CIRCUIT_COOLDOWN_MS = 15 * 60 * 1000

const SHORT_CANCEL_MS = 2500
const MAX_PENALTY = 10
const MIN_PENALTY_KEEP = 0.05
const PENALTY_ACTIVATE = 0.5
const TTFT_ALPHA = 0.25
const STALE_TTL_MS = 30 * 60 * 1000
const MANAGED_TTL_MS = 10 * 60 * 1000
const PROBE_INFLIGHT_MS = 90 * 1000
// Same failure reported by multiple hooks (onResponse + onUsage) within this window is counted once.
const CIRCUIT_FAIL_DEDUP_MS = 1500
const PRUNE_INTERVAL_MS = 60 * 1000
const MAX_ERROR_SCAN_CHARS = 2048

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

// key ("ref:<ref>" | "mem:<provider/model>") ->
// { fails, trips, openUntil, probingUntil, lastFailAt, reason, label }
const circuitMap = new Map()

let lastPruneAt = 0

const DEFAULT_CFG = Object.freeze({
  exhaustedThreshold: DEFAULT_EXHAUSTED_THRESHOLD,
  probeCooldownMs: DEFAULT_PROBE_COOLDOWN_MS,
  halfLifeMs: DEFAULT_HALF_LIFE_MS,
  ttftBaseMs: DEFAULT_TTFT_BASE_MS,
  circuitThreshold: DEFAULT_CIRCUIT_THRESHOLD,
  circuitCooldownMs: DEFAULT_CIRCUIT_COOLDOWN_MS,
})

let cachedOptionsRef = null
let cachedCfg = DEFAULT_CFG

// Pure per-call config resolution to prevent concurrent multi-group option races
function resolveConfig(options) {
  if (!options || typeof options !== 'object') return DEFAULT_CFG
  if (options === cachedOptionsRef) return cachedCfg

  const next = {
    exhaustedThreshold: DEFAULT_CFG.exhaustedThreshold,
    probeCooldownMs: DEFAULT_CFG.probeCooldownMs,
    halfLifeMs: DEFAULT_CFG.halfLifeMs,
    ttftBaseMs: DEFAULT_CFG.ttftBaseMs,
    circuitThreshold: DEFAULT_CFG.circuitThreshold,
    circuitCooldownMs: DEFAULT_CFG.circuitCooldownMs,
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
  const cTh = Number(options.circuitThreshold)
  if (Number.isFinite(cTh) && cTh >= 0) next.circuitThreshold = Math.floor(cTh)
  const cCdMin = Number(options.circuitCooldownMin)
  if (Number.isFinite(cCdMin) && cCdMin > 0) next.circuitCooldownMs = cCdMin * 60 * 1000
  const cCdMs = Number(options.circuitCooldownMs)
  if (Number.isFinite(cCdMs) && cCdMs > 0) next.circuitCooldownMs = cCdMs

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
function markExhausted(key, { source, reason, until, label }, now, cfg) {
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

function findExhaustedRecord(ref, memberKey, provider) {
  const candidates = []
  if (ref) candidates.push(`ref:${ref}`)
  if (memberKey) candidates.push(`mem:${memberKey}`)
  if (!ref && !memberKey && provider) candidates.push(`prov:${provider}`)

  for (const key of candidates) {
    const rec = exhaustedMap.get(key)
    if (rec) return { key, rec }
  }
  return null
}

// ---------- Temporary fault circuit breaker ----------
function circuitKeysFor(ref, memberKey) {
  // Account-scoped whenever an account ref is known so one account's failure never benches healthy
  // siblings on the same provider/model. Fall back to member scope only when ref is absent.
  if (ref) return [`ref:${ref}`]
  if (memberKey) return [`mem:${memberKey}`]
  return []
}

function circuitLookupKeys(ref, memberKey) {
  // Lookup honors a member-wide record only when it was created by a ref-less hook call.
  const keys = []
  if (ref) keys.push(`ref:${ref}`)
  if (memberKey) keys.push(`mem:${memberKey}`)
  return keys
}

function findActiveCircuit(ref, memberKey) {
  for (const key of circuitLookupKeys(ref, memberKey)) {
    const rec = circuitMap.get(key)
    if (rec && rec.openUntil > 0) return { key, rec }
  }
  return null
}

function recordCircuitFail(ref, memberKey, reason, label, now, cfg, immediate = false) {
  if (cfg.circuitThreshold <= 0) return
  const keys = circuitKeysFor(ref, memberKey)
  if (!keys.length) return

  const windowMs = Math.max(cfg.halfLifeMs * 2, cfg.circuitCooldownMs)
  let loggedOpen = false

  for (const key of keys) {
    let rec = circuitMap.get(key)
    if (!rec) {
      rec = { fails: 0, trips: 0, openUntil: 0, probingUntil: 0, lastFailAt: 0, reason: '', label: label || key }
      circuitMap.set(key, rec)
    }

    // Deduplicate the same failure reported twice for one request (onResponse then onUsage):
    // while already cooling down, an identical reason inside the dedup window must not escalate cooldown.
    if (
      rec.openUntil > now &&
      rec.reason === reason &&
      rec.lastFailAt > 0 &&
      now - rec.lastFailAt <= CIRCUIT_FAIL_DEDUP_MS
    ) {
      continue
    }

    const wasOpenOrProbing = rec.openUntil > 0 && (now < rec.openUntil || now <= rec.probingUntil)
    if (!wasOpenOrProbing && rec.lastFailAt > 0 && now - rec.lastFailAt > windowMs) {
      rec.fails = 0
      rec.trips = 0
    }

    rec.fails += 1
    rec.lastFailAt = now
    rec.reason = reason
    if (label) rec.label = label

    if (immediate || wasOpenOrProbing || rec.fails >= cfg.circuitThreshold) {
      rec.trips = Math.min(4, rec.trips + 1)
      const cooldown = Math.min(
        MAX_CIRCUIT_COOLDOWN_MS,
        cfg.circuitCooldownMs * Math.pow(2, rec.trips - 1)
      )
      rec.openUntil = now + cooldown
      rec.probingUntil = 0
      if (!loggedOpen) {
        loggedOpen = true
        const mins = Math.max(1, Math.round(cooldown / 60000))
        console.log(
          `auto-health: circuit open ${rec.label} (${reason}, fails=${rec.fails}, cooldown=${mins}m)`
        )
      }
    }
  }
}

function clearCircuit(ref, memberKey, why, now) {
  let logged = false
  const dropKey = (key) => {
    const prev = circuitMap.get(key)
    if (!prev) return
    circuitMap.delete(key)
    if (!logged && prev.openUntil > 0) {
      logged = true
      console.log(`auto-health: circuit closed ${prev.label} (${why})`)
    }
  }
  if (ref) dropKey(`ref:${ref}`)
  if (memberKey) {
    dropKey(`mem:${memberKey}`)
    for (const [r, info] of managedRefs) {
      if (info.memberKey === memberKey) {
        const rec = circuitMap.get(`ref:${r}`)
        if (rec && (rec.openUntil === 0 || rec.probingUntil >= now || now >= rec.openUntil)) {
          dropKey(`ref:${r}`)
        }
      }
    }
  }
}

function checkCircuitSkip(ref, memberKey, now) {
  const hit = findActiveCircuit(ref, memberKey)
  if (!hit) return null
  const { rec } = hit
  if (now < rec.openUntil) return { skip: true }
  if (now < rec.probingUntil) return { skip: true }

  rec.probingUntil = now + PROBE_INFLIGHT_MS
  console.log(`auto-health: circuit half-open probe ${rec.label} (${rec.reason})`)
  return null
}

function unlockCircuit(ref, memberKey, now) {
  for (const key of circuitLookupKeys(ref, memberKey)) {
    const r = circuitMap.get(key)
    // Only shorten an active cooldown; never clobber an in-flight half-open probe.
    if (r && r.openUntil > now) r.openUntil = now
  }
}

function pruneCircuits(now) {
  for (const [key, rec] of circuitMap) {
    if (rec.openUntil === 0 && now - rec.lastFailAt > STALE_TTL_MS) {
      circuitMap.delete(key)
    } else if (rec.openUntil > 0 && now - rec.openUntil > STALE_TTL_MS) {
      circuitMap.delete(key)
    }
  }
}

function checkSeatQuota(seat, now, cfg) {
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
        now,
        cfg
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
    markExhausted(exKey, { source: 'quota', reason: 'resting', until, label }, now, cfg)
    return true
  }

  const hit = findExhaustedRecord(ref, memberKey, provider)
  if (!hit) return false
  return now < hit.rec.until || now < hit.rec.probingUntil
}

function bodyToSnippet(body) {
  if (body == null) return ''
  if (typeof body === 'string') {
    return body.length > MAX_ERROR_SCAN_CHARS ? body.slice(0, MAX_ERROR_SCAN_CHARS) : body
  }
  try {
    const str = JSON.stringify(body)
    return str.length > MAX_ERROR_SCAN_CHARS ? str.slice(0, MAX_ERROR_SCAN_CHARS) : str
  } catch {
    const str = String(body)
    return str.length > MAX_ERROR_SCAN_CHARS ? str.slice(0, MAX_ERROR_SCAN_CHARS) : str
  }
}

function detectExhaustedResponse(status, body) {
  const code = Number(status)
  if (code === 402) return 'http-402-payment-required'
  if (code === 200 || !Number.isFinite(code)) return null
  if (code !== 400 && code !== 403 && code !== 429 && code < 500) return null
  const text = bodyToSnippet(body)
  if (!text) return null
  const m = text.match(EXHAUSTED_BODY_RE)
  return m ? `err-${code}:${m[0].slice(0, 32)}` : null
}

// Structured billing identifiers carried by SSE error payloads.
const SSE_BILLING_CODE_RE =
  /^(insufficient_quota|insufficient_balance|billing_hard_limit_reached|quota_exceeded|payment_required|arrearage|out_of_credits)$/i

// Client / throttling / overload classes that must never evict an account.
const SSE_NON_BILLING_CODE_RE =
  /^(invalid_request_error|rate_limit_error|overloaded_error|context_length_exceeded|server_error|authentication_error|permission_error|not_found_error|request_too_large|api_error|timeout_error|content_filter)$/i

// Transient throttling wording (RPM/TPM windows, retry hints) that is not a billing exhaustion.
const SSE_RATE_LIMIT_MSG_RE =
  /rate[\s_-]?limit|too\s+many\s+requests|\b(rpm|tpm|rpd|qps)\b|per\s+(second|minute)|retry[\s_-]?after|频率|限流|请求过于频繁/i

// Inspect only structured fields of an SSE error event — never regex-scan the whole serialized event.
function detectSseExhaustedEvent(event) {
  if (!event || typeof event !== 'object') return null
  const err = event.error && typeof event.error === 'object' ? event.error : event

  const status = Number(err.status || err.status_code || event.status)
  const type = typeof err.type === 'string' ? err.type.trim() : ''
  const code = err.code != null && typeof err.code !== 'object' ? String(err.code).trim() : ''
  const rawMsg = typeof err.message === 'string' ? err.message : ''
  const message = rawMsg.length > MAX_ERROR_SCAN_CHARS ? rawMsg.slice(0, MAX_ERROR_SCAN_CHARS) : rawMsg

  if (status === 402) return 'sse-402-payment-required'

  if (SSE_BILLING_CODE_RE.test(code) || SSE_BILLING_CODE_RE.test(type)) {
    return `sse-err:${(code || type).slice(0, 32)}`
  }
  if (SSE_NON_BILLING_CODE_RE.test(code) || SSE_NON_BILLING_CODE_RE.test(type)) return null
  if (!message) return null
  if (SSE_RATE_LIMIT_MSG_RE.test(message)) return null

  const m = message.match(EXHAUSTED_BODY_RE)
  return m ? `sse-err:${m[0].slice(0, 32)}` : null
}

function extractContextMeta(ctx) {
  const acc = ctx && ctx.account && typeof ctx.account === 'object' ? ctx.account : null
  const ref = String((acc && acc.ref) || '').trim()
  const provider = String((acc && acc.provider) || (ctx && ctx.provider) || '').trim()
  const model = String((acc && acc.model) || (ctx && ctx.model) || '').trim()
  const memberKey = provider && model ? `${provider}/${model}` : ''
  return { acc, ref, provider, model, memberKey }
}

// ---------- Hook 1: onAccount (pre-request eviction) ----------
export function onAccount(account, ctx) {
  const cfg = resolveConfig(ctx && ctx.options)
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
        now,
        cfg
      )
      return { skip: true }
    }
    if (exhaustedMap.has(exKey)) {
      clearExhausted(exKey, `credits-restored used=${used.toFixed(1)}%`)
    }
    const circuitDecision = checkCircuitSkip(ref, memberKey, now)
    if (circuitDecision) return circuitDecision
    return
  }

  const exHit = findExhaustedRecord(ref, memberKey, '')
  if (exHit) {
    const { rec } = exHit
    if (now < rec.until) return { skip: true }
    if (now < rec.probingUntil) return { skip: true }

    rec.probingUntil = now + PROBE_INFLIGHT_MS
    const tag = rec.source === 'quota' ? 'after reset' : 'cooldown elapsed'
    console.log(`auto-health: half-open probe ${rec.label} (${tag})`)
  }

  const circuitDecision = checkCircuitSkip(ref, memberKey, now)
  if (circuitDecision) return circuitDecision
}

// ---------- Hook 2: onResponse (error-based exhaustion detection for JSON responses) ----------
export function onResponse(body, ctx) {
  const cfg = resolveConfig(ctx && ctx.options)
  if (!ctx || typeof ctx !== 'object') return

  const now = nowMs()
  const { ref, provider, memberKey } = extractContextMeta(ctx)
  if (!isManaged(ref, memberKey, provider, now)) return

  const reason = detectExhaustedResponse(ctx.status, body)
  if (reason) {
    const exKey = exhaustKeyOf(ref, memberKey, provider)
    markExhausted(
      exKey,
      {
        source: 'error',
        reason,
        until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
        label: memberKey || provider || ref,
      },
      now,
      cfg
    )
    return
  }

  // Immediate fast-failover for deterministic auth failures on JSON error responses
  const code = Number(ctx.status)
  if (code === 401 || code === 403) {
    recordCircuitFail(ref, memberKey, `auth-${code}`, memberKey || provider || ref, now, cfg, true)
  }
}

// ---------- Hook 3: onEvent (SSE stream error detection) ----------
export const events = ['error']

export function onEvent(event, ctx) {
  const cfg = resolveConfig(ctx && ctx.options)
  if (!event || typeof event !== 'object' || !ctx || typeof ctx !== 'object') return

  const now = nowMs()
  const { ref, provider, memberKey } = extractContextMeta(ctx)
  if (!isManaged(ref, memberKey, provider, now)) return

  const reason = detectSseExhaustedEvent(event)
  if (reason) {
    const exKey = exhaustKeyOf(ref, memberKey, provider)
    markExhausted(
      exKey,
      {
        source: 'error',
        reason,
        until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
        label: memberKey || provider || ref,
      },
      now,
      cfg
    )
  }
}

// ---------- Hook 4: onUsage (health scoring + probe recovery) ----------
function classifyUsage(row) {
  const status = Number(row.status)
  const ms = Number(row.ms) || 0
  const out = Number(row.out) || 0
  const reasoning = Number(row.reasoning) || 0
  const rawTtft = Number(row.ttftMs) > 0 ? Number(row.ttftMs) : Number(row.ttft_ms)
  const ttft = rawTtft > 0 ? rawTtft : (ms > 0 ? ms : null)

  if (status === 200) {
    if (out === 0 && reasoning === 0) {
      return { kind: 'empty', delta: 0.8, ttft: null, reason: 'empty-200', immediate: false }
    }
    return { kind: 'ok', delta: 0, ttft, reason: 'ok', immediate: false }
  }

  if (status === 402) {
    return { kind: 'exhausted', delta: 3.0, ttft: null, reason: 'http-402-payment-required', immediate: true }
  }

  if (status === 400 || status === 404 || status === 422) {
    return { kind: 'ignore', delta: 0, ttft: null, reason: `client-${status}`, immediate: false }
  }

  if (status === 499) {
    if (ms > 0 && ms < SHORT_CANCEL_MS) {
      return { kind: 'ignore', delta: 0, ttft: null, reason: 'short-cancel', immediate: false }
    }
    const delta = out === 0 ? 1.6 : 1.0
    return { kind: 'fail', delta, ttft: null, reason: out === 0 ? 'stall-499' : 'stream-drop-499', immediate: false }
  }

  if (status === 401 || status === 403) {
    return { kind: 'fail', delta: 2.5, ttft: null, reason: `auth-${status}`, immediate: true }
  }

  if (status === 429) {
    return { kind: 'fail', delta: 1.8, ttft: null, reason: 'rate-limit-429', immediate: false }
  }

  if (!Number.isFinite(status) || status === 0 || status >= 500) {
    return { kind: 'fail', delta: 2.0, ttft: null, reason: `upstream-${status || 0}`, immediate: false }
  }

  return { kind: 'fail', delta: 1.0, ttft: null, reason: `http-${status}`, immediate: false }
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
  const cfg = resolveConfig(options)
  if (!row || typeof row !== 'object') return
  const provider = String(row.provider || '').trim()
  if (!provider) return

  const cls = classifyUsage(row)
  if (cls.kind === 'ignore') return

  const now = nowMs()
  const model = String(row.model || row.served || '').trim()
  const memberKey = model ? `${provider}/${model}` : ''
  const ref = String((row.account && typeof row.account === 'object' ? row.account.ref : '') || '').trim()
  const managed = isManaged(ref, memberKey, provider, now)

  if (cls.kind === 'exhausted' && managed) {
    const exKey = exhaustKeyOf(ref, memberKey, provider)
    markExhausted(
      exKey,
      {
        source: 'error',
        reason: cls.reason,
        until: Math.min(now + cfg.probeCooldownMs, nextCnResetMs(now)),
        label: memberKey || provider,
      },
      now,
      cfg
    )
  }

  if (cls.kind === 'ok') {
    // Only a 200 that answers an admitted half-open probe restores an evicted account; a late/parallel
    // 200 from another in-flight request must not clear the eviction before the cooldown probe.
    if (ref) {
      const rec = exhaustedMap.get(`ref:${ref}`)
      if (rec && rec.probingUntil >= now) clearExhausted(`ref:${ref}`, 'probe-200-ok')
      if (memberKey) {
        const mrec = exhaustedMap.get(`mem:${memberKey}`)
        if (mrec && mrec.probingUntil >= now) clearExhausted(`mem:${memberKey}`, 'probe-200-ok')
      }
    } else if (memberKey) {
      const rec = exhaustedMap.get(`mem:${memberKey}`)
      if (rec && rec.probingUntil >= now) clearExhausted(`mem:${memberKey}`, 'probe-200-ok')
      for (const [r, info] of managedRefs) {
        if (info.memberKey !== memberKey) continue
        const rrec = exhaustedMap.get(`ref:${r}`)
        if (rrec && rrec.probingUntil >= now) clearExhausted(`ref:${r}`, 'probe-200-ok')
      }
    }
    clearCircuit(ref, memberKey, 'recovered-200', now)
  } else if ((cls.kind === 'fail' || cls.kind === 'empty') && managed) {
    recordCircuitFail(ref, memberKey, cls.reason, memberKey || provider, now, cfg, cls.immediate)
  }

  if (memberKey) {
    updateStat(modelStats, memberKey, cls, 1.0, now, cfg.halfLifeMs, memberKey)
    updateStat(providerStats, provider, cls, cls.kind === 'ok' ? 1.0 : 0.45, now, cfg.halfLifeMs, null)
  } else {
    updateStat(providerStats, provider, cls, 1.0, now, cfg.halfLifeMs, provider)
  }

  if (
    now - lastPruneAt >= PRUNE_INTERVAL_MS &&
    (modelStats.size + providerStats.size > 128 || circuitMap.size > 128)
  ) {
    lastPruneAt = now
    pruneMap(modelStats, now, cfg.halfLifeMs)
    pruneMap(providerStats, now, cfg.halfLifeMs)
    pruneCircuits(now)
  }
}

// ---------- Routing strategy: weight-health ----------
function evaluateSeat(seat, now, cfg) {
  const { provider, memberKey } = parseSeat(seat)
  const mStat = memberKey ? getDecayed(modelStats, memberKey, now, cfg.halfLifeMs) : null
  const pStat = provider ? getDecayed(providerStats, provider, now, cfg.halfLifeMs) : null

  const mPen = mStat ? mStat.penalty : 0
  const pPen = pStat ? pStat.penalty : 0
  let penalty = Math.max(mPen, pPen * 0.85)

  const ttft = (mStat && mStat.ewmaTtft != null) ? mStat.ewmaTtft : (pStat ? pStat.ewmaTtft : null)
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

export const strategies = {
  'weight-health': (pool, seats, options) => {
    const cfg = resolveConfig(options)
    if (!Array.isArray(seats) || !seats.length) return []

    const now = nowMs()
    const active = []
    // cooling: cooldown still running (now < openUntil); probing: cooldown over, one half-open probe in flight
    const circuitCooling = []
    const circuitProbing = []
    const evicted = []

    for (let i = 0; i < seats.length; i++) {
      const seat = seats[i]
      const { provider, memberKey, ref } = parseSeat(seat)
      markManaged(provider, memberKey, ref, now)

      if (checkSeatQuota(seat, now, cfg)) {
        evicted.push(i)
        continue
      }

      const circuitHit = findActiveCircuit(ref, memberKey)
      const rec = circuitHit && circuitHit.rec
      if (rec && now < rec.openUntil) {
        circuitCooling.push({ i, openUntil: rec.openUntil, ref, memberKey })
      } else if (rec && now < rec.probingUntil) {
        circuitProbing.push({ i, probingUntil: rec.probingUntil, ref, memberKey })
      } else {
        // Cooldown elapsed with no probe in flight: seat rejoins the weighted pool; onAccount admits the probe.
        active.push({ i, seat, ev: evaluateSeat(seat, now, cfg) })
      }
    }

    // If no seat can serve and nothing is being probed, release the earliest-expiring cooldown so the pool
    // does not deadlock (exhausted accounts still fail fast). While a probe is in flight, never release more.
    circuitCooling.sort((a, b) => a.openUntil - b.openUntil)
    if (active.length === 0 && circuitProbing.length === 0 && circuitCooling.length > 0) {
      const earliest = circuitCooling[0]
      unlockCircuit(earliest.ref, earliest.memberKey, now)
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

    return [
      ...weightedShuffle(weightedActive),
      ...circuitProbing.map((c) => c.i),
      ...circuitCooling.map((c) => c.i),
      ...evicted,
    ]
  },
}
