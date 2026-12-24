(async () => {
  "use strict"

  const VERSION = "1.3.0"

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
    { key: "exhaustedThreshold", group: "common", label: "额度耗尽阈值", unit: "%", min: 0.1, max: 100, step: 0.1,
      desc: "宿主额度 used 达到该百分比即把座位降级，直到额度恢复。" },
    { key: "circuitThreshold", group: "common", label: "熔断阈值", unit: "次", min: 0, step: 1,
      desc: "同一座位连续故障多少次触发熔断（0 关闭）。" },
    { key: "circuitCooldownMin", group: "common", label: "熔断冷却", unit: "分钟", min: 0.1, step: 0.1,
      desc: "熔断后多久放 1 次半开试探；仍失败则指数退避，上限 15 分钟。" },
    { key: "probeCooldownMin", group: "common", label: "耗尽试探冷却", unit: "分钟", min: 1, step: 1,
      desc: "报错耗尽的座位等多久放 1 次半开试探。" },
    { key: "halfLifeMin", group: "common", label: "健康惩罚半衰期", unit: "分钟", min: 0.1, step: 0.1,
      desc: "故障惩罚分的指数衰减半衰期。" },
    { key: "ttftBaseMs", group: "common", label: "TTFT 基准", unit: "毫秒", min: 200, step: 100,
      desc: "首字延迟加权基准：比基准快则提速权重，慢则降权。" },
    { key: "tpsBase", group: "common", label: "解码吞吐基准", unit: "tok/s", min: 0, step: 10,
      desc: "纯解码速度加权基准；0 关闭吞吐加权。" },
    { key: "balanceProbeMin", group: "common", label: "额度复核间隔", unit: "分钟", min: 0.1, step: 1,
      desc: "宿主额度降级座位的复核试探间隔，失败翻倍（上限 120 分钟）。" },
    { key: "probePassGraceMin", group: "advanced", label: "试探通过宽限", unit: "分钟", min: 0.1, step: 0.1,
      desc: "balance probe 成功后被宿主过期读数再次驱逐的宽限时间。" },
    { key: "probeInflightMs", group: "advanced", label: "半开试探窗口", unit: "毫秒", min: 1000, step: 1000,
      desc: "半开试探在途多久；用量的请求开始时间落在这个窗口内才算这次试探。" },
    { key: "probeRepromoteMs", group: "advanced", label: "试探置顶间隔", unit: "毫秒", min: 0, step: 1000,
      desc: "试探期间再次置顶该座位的最小间隔。" },
    { key: "probeRepromoteMax", group: "advanced", label: "试探置顶次数", unit: "次", min: 1, step: 1,
      desc: "单个试探窗口内最多置顶次数（含首次）。" }
  ]

  const MODE_HINTS = {
    weighted: "默认模式：健康层按 seat.weight × speedFactor × healthFactor 加权随机洗牌，TTFT 与 TPS 也参与排序。",
    account: "账号顺序：健康层按账号配置顺序输出——前面的账号健康时独占流量，只有它被降级（额度耗尽、熔断、等待试探）才轮到下一个。此模式下 seat.weight、ttftBaseMs、tpsBase 不影响排序。会话亲和对热会话仍然生效，主要作用于新会话与未命中缓存的请求。"
  }

  const $ = (id) => document.getElementById(id)
  const statusEl = $("status")
  const say = (text, cls) => { statusEl.textContent = text; statusEl.className = "status" + (cls ? " " + cls : "") }

  if (!window.magpie || !window.magpie.options) {
    say("这个页面需要较新版 Magpie 的插件页面支持（缺少 window.magpie 桥）。", "err")
    return
  }

  let options = {}
  let mode = "weighted"

  function mkField(f) {
    const d = document.createElement("div")
    d.className = "field"
    const id = "f-" + f.key
    const lab = document.createElement("label")
    lab.htmlFor = id
    lab.textContent = f.label + " "
    const code = document.createElement("code")
    code.textContent = f.key
    lab.appendChild(code)
    const desc = document.createElement("div")
    desc.className = "desc"
    desc.textContent = f.desc
    const inw = document.createElement("div")
    inw.className = "in"
    const inp = document.createElement("input")
    inp.type = "number"
    inp.id = id
    inp.dataset.key = f.key
    inp.min = String(f.min)
    if (f.max !== undefined) inp.max = String(f.max)
    inp.step = String(f.step || 1)
    const unit = document.createElement("span")
    unit.className = "unit"
    unit.textContent = f.unit
    inw.append(inp, unit)
    d.append(lab, desc, inw)
    return d
  }

  for (const f of FIELDS) {
    $(f.group === "advanced" ? "advancedFields" : "commonFields").appendChild(mkField(f))
  }

  function setMode(m) {
    mode = m === "account" ? "account" : "weighted"
    const on = mode === "account"
    $("orderSwitch").setAttribute("aria-checked", on ? "true" : "false")
    $("orderSwitchState").textContent = on ? "已开启 · 账号顺序 (account)" : "已关闭 · 加权随机 (weighted)"
    $("modeHint").textContent = MODE_HINTS[mode]
  }

  $("orderSwitch").addEventListener("click", () => {
    setMode(mode === "account" ? "weighted" : "account")
  })

  function fillForm(vals) {
    const eff = Object.assign({}, DEFAULTS, vals)
    for (const f of FIELDS) {
      const v = eff[f.key]
      $(("f-") + f.key).value = v === undefined || v === null ? "" : String(v)
    }
    setMode(eff.orderMode === "account" ? "account" : "weighted")
  }

  function render(opts) {
    options = opts && typeof opts === "object" ? opts : {}
    fillForm(options)
    $("json").textContent = JSON.stringify(Object.assign({}, DEFAULTS, options), null, 2)
  }

  function collect() {
    const next = Object.assign({}, options)
    for (const f of FIELDS) {
      const raw = ($("f-" + f.key).value || "").trim()
      const n = Number(raw)
      if (raw === "" || !Number.isFinite(n)) throw new Error(f.label + "（" + f.key + "）不是数字")
      if (n < f.min) throw new Error(f.label + " 不能小于 " + f.min)
      if (f.max !== undefined && n > f.max) throw new Error(f.label + " 不能大于 " + f.max)
      next[f.key] = f.step === 1 ? Math.round(n) : n
    }
    next.orderMode = mode
    return next
  }

  $("saveBtn").addEventListener("click", async () => {
    let next
    try { next = collect() } catch (e) { say(e.message, "err"); return }
    $("saveBtn").disabled = true
    say("正在保存…")
    try {
      const saved = await window.magpie.options.set(next)
      render(saved && typeof saved === "object" ? saved : next)
      say("已保存 ✓ 下一次路由生效", "ok")
    } catch (e) {
      say("保存失败：" + (e && e.message ? e.message : e), "err")
    } finally {
      $("saveBtn").disabled = false
    }
  })

  $("resetBtn").addEventListener("click", () => {
    fillForm(DEFAULTS)
    say("已填入默认值，点「保存并生效」确认")
  })

  $("ver").textContent = "v" + VERSION
  try { await window.magpie.ready } catch (e) {}
  try { render(await window.magpie.options.get()) } catch (e) { say("读取 options 失败：" + (e && e.message ? e.message : e), "err") }
})()