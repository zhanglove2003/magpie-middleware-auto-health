(async () => {
  "use strict"

  const VERSION = "1.4.1"

  const DEFAULTS = {
    exhaustedThreshold: 99.5,
    probeCooldownMin: 60,
    halfLifeMin: 3,
    ttftBaseMs: 4000,
    tpsBase: 100,
    circuitThreshold: 2,
    circuitCooldownMin: 3,
    balanceProbeMin: 15,
    probePassGraceMin: 5,
    probeInflightMs: 300000,
    probeRepromoteMs: 15000,
    probeRepromoteMax: 3,
    orderMode: "weighted",
    adaptiveProfile: "balanced",
    accountRecovery: "immediate",
    recoverySec: 60
  }

  const FIELDS = [
    { key: "recoverySec", group: "recovery", label: "恢复时间", unit: "秒", min: 1, max: 3600, step: 1,
      desc: "从恢复到正常分配流量所需的时间。" },
    { key: "exhaustedThreshold", group: "quota", label: "额度耗尽阈值", unit: "%", min: 0.1, max: 100, step: 0.1,
      desc: "已用额度达到阈值后降低账号优先级。" },
    { key: "balanceProbeMin", group: "quota", label: "额度复核间隔", unit: "分钟", min: 0.1, step: 0.1,
      desc: "复核失败后间隔翻倍，最长 120 分钟。" },
    { key: "probeCooldownMin", group: "quota", label: "余额不足冷却", unit: "分钟", min: 1, step: 1,
      desc: "收到 HTTP 402 后等待多久再试。" },
    { key: "circuitThreshold", group: "health", label: "连续故障阈值", unit: "次", min: 0, step: 1,
      desc: "达到次数后熔断。设为 0 关闭熔断。" },
    { key: "circuitCooldownMin", group: "health", label: "熔断冷却", unit: "分钟", min: 0.1, step: 0.1,
      desc: "首次熔断后等待多久再试，最长 15 分钟。" },
    { key: "halfLifeMin", group: "health", label: "惩罚半衰期", unit: "分钟", min: 0.1, step: 0.1,
      desc: "故障惩罚分自然减半所需的时间。" },
    { key: "ttftBaseMs", group: "speed", label: "首字延迟基准", unit: "毫秒", min: 200, step: 100,
      desc: "首字响应越快，账号权重越高。" },
    { key: "tpsBase", group: "speed", label: "解码速度基准", unit: "tok/s", min: 0, step: 10,
      desc: "生成越快，权重越高。设为 0 关闭。" },
    { key: "probePassGraceMin", group: "advanced", label: "试探通过宽限期", unit: "分钟", min: 0.1, step: 0.1,
      desc: "试探成功后，等待网关更新额度读数。" },
    { key: "probeInflightMs", group: "advanced", label: "半开试探窗口", unit: "毫秒", min: 1, step: 1,
      desc: "只用在窗口内开始的请求判断恢复情况。" },
    { key: "probeRepromoteMs", group: "advanced", label: "试探置顶间隔", unit: "毫秒", min: 0, step: 1000,
      desc: "试探期间两次置顶之间的最短时间。" },
    { key: "probeRepromoteMax", group: "advanced", label: "试探置顶上限", unit: "次", min: 1, step: 1,
      desc: "每个试探窗口最多置顶几次，含首次。" }
  ]

  const MODE_HINTS = {
    weighted: "综合账号权重、健康状态和响应速度，优先分配给表现更好的账号。",
    account: "按配置顺序使用健康账号，额度耗尽或熔断后自动切换到下一个。",
    adaptive: "根据同组账号近期的首字等待、生成速度和故障情况自动调整权重。"
  }
  const PROFILE_HINTS = {
    fast: "更偏向响应快、生成快的账号，容忍偶发故障。",
    balanced: "兼顾速度与可靠性，适合日常使用。",
    stable: "更看重可靠性，减少近期故障账号的流量。"
  }
  const ACCOUNT_HINTS = {
    immediate: "前面的账号恢复后，立即按原顺序分配请求。",
    stable: "前面的账号在恢复期内没有再出错，才按原顺序分配请求。",
    sticky: "继续使用本组当前账号，直到它额度耗尽、熔断或退出分组。"
  }

  // Legacy millisecond overrides take precedence in the middleware. Show their
  // effective value and keep the override in sync when the user edits minutes.
  function allowsZeroMs(key) {
    return key === "probeCooldownMin" || key === "probePassGraceMin"
  }

  function overrideMinutes(opts, key) {
    if (!key.endsWith("Min")) return null
    const ms = Number(opts[key.slice(0, -3) + "Ms"])
    return Number.isFinite(ms) && (ms > 0 || (allowsZeroMs(key) && ms === 0)) ? ms / 60000 : null
  }

  const $ = (id) => document.getElementById(id)
  const tabs = [$("settingsTab"), $("compareTab")]
  function showTab(tab) {
    const entering = tab === $("compareTab") && $("comparePanel").hidden
    for (const button of tabs) {
      const selected = button === tab
      button.setAttribute("aria-selected", String(selected))
      button.tabIndex = selected ? 0 : -1
      $(button.getAttribute("aria-controls")).hidden = !selected
    }
    $("resetBtn").hidden = tab === $("compareTab")
    if (entering && !file) compare()
  }
  for (const tab of tabs) {
    tab.addEventListener("click", () => showTab(tab))
    tab.addEventListener("keydown", e => {
      const index = tabs.indexOf(tab)
      let target
      switch (e.key) {
        case "ArrowRight": target = tabs[(index + 1) % tabs.length]; break
        case "ArrowLeft": target = tabs[(index + tabs.length - 1) % tabs.length]; break
        case "Home": target = tabs[0]; break
        case "End": target = tabs[tabs.length - 1]; break
        default: return
      }
      e.preventDefault()
      showTab(target)
      target.focus()
    })
  }

  const since = $("compareSince")
  const days = $("compareDays")
  const picker = $("compareFile")
  const scope = $("compareScope")
  const report = $("compareReport")
  const metrics = $("compareMetrics")
  const comparisonStatus = $("compareStatus")
  const automatic = window.autoHealthReport
  const manual = $("manualLog")
  let file = null
  let groups = []
  let revision = 0
  let pendingReport
  let selectedGroup = ""
  let labels = []
  let reloadBlocked = false

  const STATE_KEY = "__autoHealth"
  function readSavedState() {
    try {
      const raw = window.name
      if (!raw || raw[0] !== "{") return null
      const parsed = JSON.parse(raw)
      if (!parsed || parsed[STATE_KEY] !== 1) return null
      window.name = ""
      return parsed
    } catch {
      return null
    }
  }

  function serviceUrl() {
    const loc = window.location
    if (loc?.pathname && /\/_magpie\/service(?:\/|$)/.test(loc.pathname)) return "./"
    const port = Number(options?.comparisonPort)
    const localPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 34783
    if (loc?.protocol === "http:" && loc?.hostname === "127.0.0.1" &&
        loc.pathname === "/" && Number(loc.port) !== localPort) {
      return "http://127.0.0.1:" + localPort + "/"
    }
    return "./"
  }

  function captureDraft() {
    const fields = {}
    for (const f of FIELDS) fields[f.key] = $("f-" + f.key).value
    return {
      mode,
      profile: profile.value,
      recovery: recovery.value,
      since: since.value,
      days: days.value,
      scope: selectedGroup,
      fields
    }
  }

  function reloadService() {
    if (!window.location || typeof window.location.replace !== "function") return false
    const tab = $("comparePanel").hidden ? "settings" : "compare"
    const payload = {
      [STATE_KEY]: 1,
      tab,
      days: days.value,
      since: since.value,
      scope: selectedGroup,
      draft: loaded && formState() !== snapshot ? captureDraft() : null,
      autoReloaded: true
    }
    try {
      window.name = JSON.stringify(payload)
    } catch {}
    reloadBlocked = true
    window.location.replace(serviceUrl())
    return true
  }

  function restoreSavedState(state) {
    if (!state) return
    reloadBlocked = !!state.autoReloaded
    if (state.days && [...days.options].some(o => o.value === state.days)) days.value = state.days
    if (typeof state.since === "string") since.value = state.since
    if (typeof state.scope === "string") selectedGroup = state.scope
    if (state.draft) {
      const d = state.draft
      if (typeof d.profile === "string" && [...profile.options].some(o => o.value === d.profile)) {
        profile.value = d.profile
      }
      if (typeof d.recovery === "string" && [...recovery.options].some(o => o.value === d.recovery)) {
        recovery.value = d.recovery
      }
      if (d.fields && typeof d.fields === "object") {
        for (const f of FIELDS) {
          if (typeof d.fields[f.key] === "string") $("f-" + f.key).value = d.fields[f.key]
        }
      }
      if (typeof d.since === "string") since.value = d.since
      if (typeof d.mode === "string") setMode(d.mode)
      edited()
    }
    if (state.tab === "compare") showTab($("compareTab"))
  }

  const pendingState = readSavedState()

  function drawMetrics() {
    const group = groups[scope.selectedIndex]
    if (!group) return
    metrics.replaceChildren()
    selectedGroup = scope.value
    const results = group.metrics
    const wait = results[0]
    let summary
    if (wait.gain === null) {
      summary = "首字等待样本不足，暂不计算变化幅度。"
    } else if (Math.abs(wait.gain) < 0.05) {
      summary = "两个时段的首字等待中位数基本持平。"
    } else {
      const delta = Math.abs(wait.before - wait.after).toLocaleString("zh-CN")
      summary = labels[1] + "的首字等待中位数" + (wait.gain > 0 ? "缩短了 " : "增加了 ") + delta + " ms。"
    }
    $("compareSummary").textContent = summary
    for (const m of results) {
      const card = $("compareMetric").content.firstElementChild.cloneNode(true)
      card.querySelector("h3").textContent = m.title
      const change = card.querySelector("strong")
      if (m.gain === null) {
        change.textContent = "样本不足"
      } else if (Math.abs(m.gain) < 0.05) {
        change.textContent = "基本持平"
      } else {
        const better = m.gain > 0
        const verb = m.speed ? (better ? "提高" : "降低") : (better ? "缩短" : "延长")
        change.className = better ? "better" : "worse"
        change.textContent = verb + " " + Math.abs(m.gain).toFixed(1) + "%"
      }
      const max = Math.max(m.before, m.after)
      const values = card.querySelectorAll("b")
      const periods = card.querySelectorAll(".metric-line span")
      const bars = card.querySelectorAll(".compare-track > div")
      for (const [i, value] of [m.before, m.after].entries()) {
        periods[i].textContent = labels[i]
        values[i].textContent = value === null ? "—" :
          m.speed ? value.toFixed(1) + " tok/s" : value.toLocaleString("zh-CN") + " ms"
        bars[i].style.width = (value ? value / max * 100 : 0) + "%"
      }
      card.querySelector(".sample-count").textContent = "样本（前 / 后） " + m.counts.join(" / ") +
        (m.gain === null ? " · 各需 " + SpeedComparison.minSamples + " 条" : "")
      metrics.appendChild(card)
    }
  }

  async function compare() {
    const id = ++revision
    pendingReport?.abort()
    const count = Number(days.value)
    const span = count * 86400000
    const now = Date.now()
    const cut = since.value ? new Date(since.value).getTime() : now - span
    labels = since.value ? ["启用前", "启用后"] : ["前 " + count + " 天", "近 " + count + " 天"]
    groups = []
    scope.replaceChildren()
    metrics.replaceChildren()
    $("compareSummary").textContent = ""
    report.hidden = true
    const refresh = $("compareRefresh")
    const reload = $("compareReload")
    refresh.hidden = !!file || !automatic
    refresh.disabled = false
    reload.hidden = true
    $("compareSource").textContent = file ? "本地文件 · " + file.name : automatic ? "网关日志 · 自动读取" : "手动读取本地日志"
    if (!automatic) manual.open = true
    $("compareClear").hidden = !file
    $("compareClear").textContent = automatic ? "返回自动读取" : "清除数据"
    $("comparePick").textContent = file ? "重新选择" : "选择日志"
    $("dropZone").classList.toggle("selected", !!file)
    $("logName").textContent = file ? file.name : "将 usage.jsonl 拖到这里"
    const note = text => { comparisonStatus.textContent = text }
    const period = $("comparePeriod")
    period.textContent = ""
    if (!Number.isFinite(cut) || cut <= 0 || cut > now) return note("请填写有效的策略启用时间，或留空比较最近两个时段。")
    const format = t => new Date(t).toLocaleString("zh-CN", { hour12: false, dateStyle: "short", timeStyle: "short" })
    period.textContent = labels[0] + "与" + labels[1] + " · " + format(cut - span) + " 至 " + format(cut) + " 至 " + format(Math.min(cut + span, now))
    if (!file && (!automatic || $("comparePanel").hidden)) return note("")
    note(file ? "正在读取本地日志…" : "正在读取网关统计…")
    refresh.disabled = true
    try {
      let result
      if (file) {
        result = await SpeedComparison.report(file, cut, span,
          () => id === revision, percent => note("正在读取本地日志… " + percent + "%"))
      } else {
        pendingReport = new AbortController()
        result = await automatic(cut, count, pendingReport.signal)
      }
      if (!result || id !== revision) return
      reloadBlocked = false
      const skipped = result.invalid ? " 已跳过 " + result.invalid + " 行无效 JSON。" : ""
      if (!Number.isFinite(result.first)) return note("没有找到含首字时间的有效请求，请检查日志。" + skipped)
      const range = "日志有效范围 " + format(result.first) + " 至 " + format(result.last) + "。"
      groups = result.groups
      if (!groups.length) return note(range + " 所选时段没有数据，请调整启用时间或范围。" + skipped)
      for (const group of groups) {
        const label = (group.request || "未记录请求名") + " → " + group.model
        const key = JSON.stringify([group.request, group.model])
        scope.add(new Option(label + "（" + group.metrics[0].counts.join(" / ") + "）", key))
      }
      if ([...scope.options].some(option => option.value === selectedGroup)) scope.value = selectedGroup
      note(skipped)
      drawMetrics()
      report.hidden = false
    } catch (err) {
      if (id !== revision) return
      if (!file && err && err.status === 403) {
        if (!reloadBlocked && reloadService()) return
        manual.open = true
        reload.hidden = false
        note(err.message)
        return
      }
      manual.open = true
      if (file) note("读取失败，请重新选择 usage.jsonl。" + (err.message || ""))
      else {
        if (err instanceof TypeError) reload.hidden = false
        note(err instanceof TypeError ? "暂时无法连接网关统计服务，请刷新或手动选择日志。" : err.message)
      }
    } finally {
      if (id === revision) refresh.disabled = false
    }
  }

  $("comparePick").addEventListener("click", () => picker.click())
  function chooseFile(selected) {
    if (!selected) return
    file = selected
    compare()
  }
  picker.addEventListener("change", () => {
    chooseFile(picker.files[0])
    picker.value = ""
  })
  const dropZone = $("dropZone")
  dropZone.addEventListener("dragover", e => {
    e.preventDefault()
    dropZone.classList.add("dragging")
  })
  dropZone.addEventListener("dragleave", e => {
    if (!dropZone.contains(e.relatedTarget)) dropZone.classList.remove("dragging")
  })
  dropZone.addEventListener("drop", e => {
    e.preventDefault()
    dropZone.classList.remove("dragging")
    chooseFile(e.dataTransfer.files[0])
  })
  $("compareClear").addEventListener("click", () => {
    file = null
    manual.open = !automatic
    compare()
  })
  $("compareRefresh").addEventListener("click", compare)
  $("compareReload").addEventListener("click", reloadService)
  since.addEventListener("change", compare)
  days.addEventListener("change", compare)
  scope.addEventListener("change", drawMetrics)

  const statusEl = $("status")
  const say = (text, cls) => { statusEl.textContent = text; statusEl.className = "status" + (cls ? " " + cls : "") }

  const bridge = window.magpie && window.magpie.options
  const preview = "本地预览 · 请在 Magpie 内保存"
  let snapshot = ""
  let loaded = false

  let options = {}
  let mode = "weighted"

  function mkField(f) {
    const d = document.createElement("div")
    d.className = "field"
    const id = "f-" + f.key
    const lab = document.createElement("label")
    lab.htmlFor = id
    lab.textContent = f.label
    lab.title = f.key
    const copy = document.createElement("div")
    const desc = document.createElement("div")
    desc.className = "desc"
    desc.textContent = f.desc
    const inw = document.createElement("div")
    inw.className = "in"
    const inp = document.createElement("input")
    inp.type = "number"
    inp.id = id
    desc.id = id + "-hint"
    inp.setAttribute("aria-describedby", desc.id + " " + id + "-unit")
    if (f.max !== undefined) inp.max = String(f.max)
    const unit = document.createElement("span")
    unit.id = id + "-unit"
    unit.className = "unit"
    unit.textContent = f.unit
    inw.append(inp, unit)
    copy.append(lab, desc)
    d.append(copy, inw)
    return d
  }

  for (const f of FIELDS) {
    $(f.group + "Fields").appendChild(mkField(f))
  }

  const modes = [...document.querySelectorAll('input[name="orderMode"]')]
  const profile = $("adaptiveProfile")
  const recovery = $("accountRecovery")

  function setMode(m) {
    const value = String(m).trim().toLowerCase()
    mode = modes.some(input => input.value === value) ? value : DEFAULTS.orderMode
    for (const input of modes) input.checked = input.value === mode
    const account = mode === "account"
    const adaptive = mode === "adaptive"
    $("routing").classList.toggle("account", account)
    $("routing").classList.toggle("adaptive", adaptive)
    $("modeHint").textContent = MODE_HINTS[mode]
    $("policy").hidden = !account && !adaptive
    $("accountField").hidden = !account
    $("adaptiveField").hidden = !adaptive
    $("accountHint").textContent = ACCOUNT_HINTS[recovery.value]
    $("profileHint").textContent = PROFILE_HINTS[profile.value]
    $("recoveryFields").hidden = !adaptive && !(account && recovery.value === "stable")
    $("f-recoverySec-hint").textContent = account ?
      "观察期间若再次出错，重新计时。没有其他健康账号时立即启用。" :
      "账号恢复后，从正常权重的 20% 逐步升至 100%。"
    $("speedNotice").hidden = mode === "weighted"
    $("speedNotice").textContent = account ? "按账号顺序路由时，以下参数不参与排序。" :
      "同组有足够样本时自动使用组内中位数，否则使用下方基准。解码基准设为 0 始终关闭解码调权。"
  }

  for (const input of [...modes, profile, recovery]) {
    input.addEventListener("change", () => {
      setMode(modes.find(radio => radio.checked).value)
      edited()
    })
  }

  function fillForm(vals) {
    const eff = Object.assign({}, DEFAULTS, vals)
    if (eff.tpsBase == null || eff.tpsBase === "" || typeof eff.tpsBase === "boolean") {
      eff.tpsBase = DEFAULTS.tpsBase
    }
    const date = new Date(eff.comparisonSince)
    const local = Number.isFinite(eff.comparisonSince) && Number.isFinite(date.getTime()) ?
      new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ""
    if (since.value !== local) {
      since.value = local
      compare()
    }
    for (const f of FIELDS) {
      const input = $("f-" + f.key)
      const legacy = overrideMinutes(eff, f.key)
      const v = legacy ?? eff[f.key]
      input.min = legacy === null ? String(f.min) : "0"
      input.step = legacy === null ? String(f.step) : "any"
      input.value = v === undefined || v === null ? "" : String(v)
    }
    for (const input of [profile, recovery]) {
      input.value = String(eff[input.id]).trim().toLowerCase()
      if (!input.value) input.value = DEFAULTS[input.id]
    }
    setMode(eff.orderMode)
    for (const input of document.querySelectorAll("[aria-invalid]")) input.removeAttribute("aria-invalid")
  }

  function formState() {
    return JSON.stringify([mode, profile.value, recovery.value, since.value, ...FIELDS.map(f => $("f-" + f.key).value)])
  }

  function edited(event) {
    if (event) event.target.removeAttribute("aria-invalid")
    if (!loaded) return
    const changed = formState() !== snapshot
    say(!bridge ? preview : changed ? "有未保存的更改" : "与已保存的配置一致", changed && bridge ? "dirty" : "")
  }
  $("settingsPanel").addEventListener("input", edited)
  since.addEventListener("input", edited)

  function render(opts) {
    options = opts && typeof opts === "object" ? opts : {}
    fillForm(options)
    snapshot = formState()
    $("json").textContent = JSON.stringify(Object.assign({}, DEFAULTS, options), null, 2)
  }

  function invalid(input, message) {
    showTab(input === since ? $("compareTab") : $("settingsTab"))
    if (input.closest("#advanced")) $("advanced").open = true
    input.setAttribute("aria-invalid", "true")
    input.focus()
    throw new Error(message)
  }

  function collect() {
    const next = Object.assign({}, options)
    for (const f of FIELDS) {
      const input = $("f-" + f.key)
      const n = input.valueAsNumber
      if (f.group === "recovery" && $("recoveryFields").hidden &&
          !(n >= f.min && n <= f.max)) continue
      const legacy = overrideMinutes(options, f.key)
      if (!Number.isFinite(n)) invalid(input, "请填写" + f.label)
      if (n < Number(input.min)) invalid(input, f.label + "不能小于 " + input.min)
      if (legacy !== null && n === 0 && !allowsZeroMs(f.key)) invalid(input, f.label + "必须大于 0")
      if (f.max !== undefined && n > f.max) invalid(input, f.label + "不能大于 " + f.max)
      if (f.unit === "次" && !Number.isInteger(n)) invalid(input, f.label + "必须是整数")
      next[f.key] = n
      if (legacy !== null && legacy !== n) next[f.key.slice(0, -3) + "Ms"] = n * 60000
    }
    next.orderMode = mode
    next.adaptiveProfile = profile.value
    next.accountRecovery = recovery.value
    if (since.value) {
      const time = new Date(since.value).getTime()
      if (!Number.isFinite(time) || time > Date.now()) invalid(since, "请检查策略启用时间")
      next.comparisonSince = time
    } else {
      delete next.comparisonSince
    }
    return next
  }

  $("saveBtn").addEventListener("click", async () => {
    let next
    try { next = collect() } catch (e) { say(e.message, "err"); return }
    $("saveBtn").disabled = true
    const submitted = formState()
    say("正在保存…")
    try {
      const saved = await window.magpie.options.set(next)
      options = saved && typeof saved === "object" ? saved : next
      if (submitted === formState()) {
        render(options)
        say("已保存，下次路由生效", "ok")
      } else {
        snapshot = submitted
        $("json").textContent = JSON.stringify(Object.assign({}, DEFAULTS, options), null, 2)
        edited()
      }
    } catch (e) {
      say("保存失败：" + (e && e.message ? e.message : e), "err")
    } finally {
      $("saveBtn").disabled = false
    }
  })

  $("resetBtn").addEventListener("click", () => {
    fillForm(DEFAULTS)
    say(bridge ? "已填入默认值，保存后生效" : preview)
  })

  $("ver").textContent = "v" + VERSION
  render({})
  compare()
  if (!bridge) {
    $("jsonLabel").textContent = "默认配置（JSON）"
    loaded = true
    say(preview)
    return
  }
  say("正在读取设置…")
  try {
    await window.magpie.ready
    const saved = await bridge.get()
    // Static Magpie pages have connect-src 'none'. Navigate this frame to
    // the declared service, using loopback only inside the desktop app.
    if (!automatic && window.location) {
      const { protocol, hostname } = window.location
      const desktop = protocol === "wails:" || hostname === "wails.localhost"
      const port = Number(saved?.comparisonPort)
      const localPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 34783
      const service = window.magpie.service || (desktop ? "http://127.0.0.1:" + localPort + "/" : "")
      if (service) return window.location.replace(service)
    }
    render(saved)
    loaded = true
    $("saveBtn").disabled = false
    say("保存后，下次路由生效")
    restoreSavedState(pendingState)
  } catch (e) {
    $("jsonLabel").textContent = "默认配置（JSON）"
    say("读取设置失败，请重新打开页面。" + (e.message || ""), "err")
  }
})()
