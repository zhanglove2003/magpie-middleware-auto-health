(async () => {
  "use strict"

  const VERSION = "1.3.1"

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
    orderMode: "weighted"
  }

  const FIELDS = [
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
    { key: "probeInflightMs", group: "advanced", label: "半开试探窗口", unit: "毫秒", min: 1000, step: 1000,
      desc: "只用在窗口内开始的请求判断恢复情况。" },
    { key: "probeRepromoteMs", group: "advanced", label: "试探置顶间隔", unit: "毫秒", min: 0, step: 1000,
      desc: "试探期间两次置顶之间的最短时间。" },
    { key: "probeRepromoteMax", group: "advanced", label: "试探置顶上限", unit: "次", min: 1, step: 1,
      desc: "每个试探窗口最多置顶几次，含首次。" }
  ]

  const MODE_HINTS = {
    weighted: "综合账号权重、健康状态和响应速度，优先分配给表现更好的账号。",
    account: "按配置顺序使用健康账号。前一个账号额度耗尽或熔断后，自动切换到下一个。"
  }

  const $ = (id) => document.getElementById(id)
  const tabs = [$("settingsTab"), $("compareTab")]
  function showTab(tab) {
    for (const button of tabs) {
      const selected = button === tab
      button.setAttribute("aria-selected", String(selected))
      button.tabIndex = selected ? 0 : -1
      $(button.getAttribute("aria-controls")).hidden = !selected
    }
    $("resetBtn").hidden = tab === $("compareTab")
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
  let file = null
  let groups = []
  let revision = 0

  function drawMetrics() {
    const group = groups[scope.selectedIndex]
    if (!group) return
    metrics.replaceChildren()
    const results = SpeedComparison.summarize(group)
    const wait = results[0]
    let summary
    if (wait.gain === null) {
      summary = "首字等待样本不足，暂不计算变化幅度。"
    } else if (Math.abs(wait.gain) < 0.05) {
      summary = "启用前后的首字等待中位数基本持平。"
    } else {
      const delta = Math.abs(wait.before - wait.after).toLocaleString("zh-CN")
      summary = "启用后，首字等待中位数" + (wait.gain > 0 ? "缩短了 " : "增加了 ") + delta + " ms。"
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
      const labels = card.querySelectorAll("b")
      const bars = card.querySelectorAll(".compare-track > div")
      for (const [i, value] of [m.before, m.after].entries()) {
        labels[i].textContent = value === null ? "—" :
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
    const previous = scope.value
    const cut = new Date(since.value).getTime()
    groups = []
    scope.replaceChildren()
    metrics.replaceChildren()
    $("compareSummary").textContent = ""
    report.hidden = true
    $("compareClear").hidden = !file
    $("comparePick").textContent = file ? "重新选择" : "选择日志"
    $("dropZone").classList.toggle("selected", !!file)
    $("logName").textContent = file ? file.name : "将 usage.jsonl 拖到这里"
    const note = text => { comparisonStatus.textContent = text }
    $("logHint").textContent = file ? "已选择本地文件" : "选择包含启用前后请求的网关日志"
    if (!Number.isFinite(cut)) return note(file ? "请填写实际启用时间。" : "")
    if (cut > Date.now()) return note("启用时间不能晚于当前时间。")
    if (!file) return note("")
    note("正在读取本地日志…")
    try {
      const result = await SpeedComparison.readLog(file, cut, Number(days.value) * 86400000,
        () => id === revision, percent => note("正在读取本地日志… " + percent + "%"))
      if (!result || id !== revision) return
      const skipped = result.invalid ? " 已跳过 " + result.invalid + " 行无效 JSON。" : ""
      if (!Number.isFinite(result.first)) return note("没有找到含首字时间的有效请求，请检查日志。" + skipped)
      const format = t => new Date(t).toLocaleString("zh-CN", { hour12: false })
      const range = "日志有效范围 " + format(result.first) + " 至 " + format(result.last) + "。"
      groups = result.groups
      if (!groups.length) return note(range + " 所选时段没有数据，请调整启用时间或范围。" + skipped)
      for (const group of groups) {
        const label = (group.request || "未记录请求名") + " → " + group.model
        scope.add(new Option(label + "（" + group.before.ttft.length + " / " + group.after.ttft.length + "）", group.key))
      }
      if (groups.some(g => g.key === previous)) scope.value = previous
      $("logHint").textContent = range
      note(skipped)
      drawMetrics()
      report.hidden = false
    } catch (err) {
      if (id === revision) note("读取失败，请重新选择 usage.jsonl。" + (err.message || ""))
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
  $("compareClear").addEventListener("click", () => { file = null; compare() })
  since.addEventListener("change", compare)
  days.addEventListener("change", compare)
  scope.addEventListener("change", drawMetrics)
  compare()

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
    inp.min = String(f.min)
    if (f.max !== undefined) inp.max = String(f.max)
    inp.step = String(f.step || 1)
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

  function setMode(m) {
    mode = String(m).trim().toLowerCase() === "account" ? "account" : "weighted"
    const on = mode === "account"
    $("orderSwitch").setAttribute("aria-checked", on ? "true" : "false")
    $("orderSwitchState").textContent = on ? "账号顺序优先" : "健康度优先"
    $("routing").classList.toggle("account", on)
    $("speedNotice").hidden = !on
    $("modeHint").textContent = MODE_HINTS[mode]
  }

  $("orderSwitch").addEventListener("click", () => {
    setMode(mode === "account" ? "weighted" : "account")
    edited()
  })

  function fillForm(vals) {
    const eff = Object.assign({}, DEFAULTS, vals)
    const date = new Date(eff.comparisonSince)
    const local = Number.isFinite(eff.comparisonSince) && Number.isFinite(date.getTime()) ?
      new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ""
    if (since.value !== local) {
      since.value = local
      compare()
    }
    for (const f of FIELDS) {
      const v = eff[f.key]
      $(("f-") + f.key).value = v === undefined || v === null ? "" : String(v)
    }
    setMode(eff.orderMode)
    for (const input of document.querySelectorAll("[aria-invalid]")) input.removeAttribute("aria-invalid")
  }

  function formState() {
    return JSON.stringify([mode, since.value, ...FIELDS.map(f => $("f-" + f.key).value)])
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
      if (!Number.isFinite(n)) invalid(input, "请填写" + f.label)
      if (n < f.min) invalid(input, f.label + "不能小于 " + f.min)
      if (f.max !== undefined && n > f.max) invalid(input, f.label + "不能大于 " + f.max)
      if (f.unit === "次" && !Number.isInteger(n)) invalid(input, f.label + "必须是整数")
      next[f.key] = n
    }
    next.orderMode = mode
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
  if (!bridge) {
    $("jsonLabel").textContent = "默认配置（JSON）"
    loaded = true
    say(preview)
    return
  }
  say("正在读取设置…")
  try {
    await window.magpie.ready
    render(await bridge.get())
    loaded = true
    $("saveBtn").disabled = false
    say("保存后，下次路由生效")
  } catch (e) {
    $("jsonLabel").textContent = "默认配置（JSON）"
    say("读取设置失败，请重新打开页面。" + (e.message || ""), "err")
  }
})()
