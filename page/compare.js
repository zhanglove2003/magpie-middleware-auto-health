// The gateway and the offline classic script use the same sampling rules.
const SpeedComparison = (() => {
  "use strict"

  const minSamples = 20

  // In usage.jsonl, out already includes reasoning. When reasoning was hidden
  // from the stream, only the visible answer has a measurable decode window.
  function decodeRate(row, tokens, ttft) {
    const reasoning = row.reasoning ?? 0
    if (!Number.isSafeInteger(reasoning) || reasoning < 0 || reasoning > tokens) return null
    let start = ttft
    if (reasoning > 0 && !(row.first_reasoning_ms > 0)) {
      if (!Number.isFinite(row.first_text_ms) || row.first_text_ms < ttft) return null
      tokens -= reasoning
      start = row.first_text_ms
    } else if (Number.isFinite(row.first_reasoning_ms) && row.first_reasoning_ms > 0) {
      start = Math.min(start, row.first_reasoning_ms)
    } else if (row.reasoning_hidden) {
      return null
    }
    const ms = row.ms - start
    if (tokens < 50 || ms < 300) return null
    const rate = tokens * 1000 / ms
    return rate <= 2000 ? rate : null
  }

  function sample(row) {
    if (!row || row.rejected || row.handed_on || row.status !== 200) return null
    const time = typeof row.t === "string" ? Date.parse(row.t) : row.time
    const ttft = row.ttft_ms ?? row.ttftMs
    const tokens = row.out ?? row.output
    const model = row.served || row.model
    const request = row.req || row.requested || ""
    if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(ttft) || ttft <= 0 ||
        !Number.isFinite(row.ms) || row.ms < ttft || !Number.isSafeInteger(tokens) || tokens <= 0 ||
        typeof model !== "string" || !model.trim() || typeof request !== "string") return null
    return { time, request, model, ttft, rate: decodeRate(row, tokens, ttft) }
  }

  function bucket() {
    return { ttft: [], rate: [] }
  }

  async function readLog(file, since, span, current = () => true, progress = () => {}) {
    const groups = new Map()
    let first = Infinity, last = -Infinity, invalid = 0
    function readLine(line) {
      if (!line.trim()) return
      let row
      try { row = JSON.parse(line) } catch { invalid++; return }
      const item = sample(row)
      if (!item) return
      first = Math.min(first, item.time)
      last = Math.max(last, item.time)
      if (item.time < since - span || item.time >= since + span) return
      const key = JSON.stringify([item.request, item.model])
      if (!groups.has(key)) {
        groups.set(key, { key, request: item.request, model: item.model, before: bucket(), after: bucket() })
      }
      const group = groups.get(key)
      const side = item.time < since ? group.before : group.after
      side.ttft.push(item.ttft)
      if (item.rate !== null) side.rate.push(item.rate)
    }

    // File.slice yields to the browser between chunks. Keep UTF-8 sequences
    // and unfinished JSON lines across boundaries, including an unterminated EOF.
    const chunk = 512 * 1024
    const decoder = new TextDecoder()
    let tail = ""
    for (let offset = 0; offset < file.size; offset += chunk) {
      const bytes = await file.slice(offset, offset + chunk).arrayBuffer()
      if (!current()) return null
      const lines = (tail + decoder.decode(bytes, { stream: true })).split("\n")
      tail = lines.pop()
      if (tail.length > 2 * 1024 * 1024) throw new Error("单行过长，请选择 Magpie 的 usage.jsonl 文件。")
      for (const line of lines) readLine(line)
      progress(Math.min(100, Math.floor((offset + bytes.byteLength) / file.size * 100)))
    }
    readLine(tail + decoder.decode())
    // Prefer the best represented pair, never the pair with the biggest gain.
    const count = g => Math.min(g.before.ttft.length, g.after.ttft.length)
    const total = g => g.before.ttft.length + g.after.ttft.length
    const list = Array.from(groups.values()).sort((a, b) => count(b) - count(a) || total(b) - total(a))
    return { groups: list, first, last, invalid }
  }

  function median(sorted) {
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  }

  function summarize(group) {
    for (const side of [group.before, group.after]) {
      side.ttft.sort((a, b) => a - b)
      side.rate.sort((a, b) => a - b)
    }
    function metric(title, key, stat) {
      const values = [group.before[key], group.after[key]]
      const [before, after] = values.map(v => v.length ? stat(v) : null)
      const speed = key === "rate"
      const counts = values.map(v => v.length)
      const gain = Math.min(...counts) < minSamples ? null :
        (speed ? after - before : before - after) / before * 100
      return { title, speed, before, after, counts, gain }
    }
    return [
      metric("首字等待 · 中位数", "ttft", median),
      metric("生成速度 · 中位数", "rate", median),
      metric("首字等待 · P90", "ttft", v => v[Math.ceil(v.length * 0.9) - 1])
    ]
  }

  // Only aggregate values cross the page service boundary. Keep the timing
  // arrays private even for groups with too few samples to show a percentage.
  async function report(file, since, span, current, progress) {
    const data = await readLog(file, since, span, current, progress)
    if (!data) return null
    return {
      first: Number.isFinite(data.first) ? data.first : null,
      last: Number.isFinite(data.last) ? data.last : null,
      invalid: data.invalid,
      groups: data.groups.map(group => ({
        request: group.request, model: group.model, metrics: summarize(group)
      }))
    }
  }

  return { readLog, summarize, report, minSamples }
})()

if (typeof module !== "undefined") module.exports = SpeedComparison
