// Only loaded in the service document. The original static page's bridge
// belongs to the previous document. Magpie addresses the same frame by
// contentWindow across navigation, so rejoin its options and theme channel.
(() => {
  "use strict"
  const key = document.currentScript.dataset.key
  window.autoHealthReport = async (since, days, signal) => {
    const query = new URLSearchParams({ since, days })
    const response = await fetch("./?" + query, {
      method: "POST", body: key, credentials: "omit", redirect: "error", signal
    })
    if (response.status === 404) throw new Error("网关还没有 usage.jsonl，请在产生请求后刷新。")
    if (response.status === 403) {
      const error = new Error("统计服务已重启，请重新加载页面。")
      error.status = 403
      throw error
    }
    if (!response.ok) throw new Error("暂时无法读取网关日志，请稍后刷新。")
    return response.json()
  }

  if (window.parent === window) return
  const pending = new Map()
  let nextId = 0
  function call(method, params) {
    const id = "auto-health-" + ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error("Magpie 没有响应"))
      }, 15000)
      pending.set(id, { resolve, reject, timer })
      parent.postMessage({ magpie: 1, id, method, params }, "*")
    })
  }
  function theme(data) {
    const root = document.documentElement
    root.dataset.theme = data.dark ? "dark" : "light"
    root.style.colorScheme = root.dataset.theme
    for (const [name, value] of Object.entries(data.tokens || {})) {
      root.style.setProperty("--magpie-" + name, value)
    }
  }
  window.addEventListener("message", event => {
    const msg = event.data
    if (event.source !== parent || msg?.magpie !== 1) return
    if (msg.event === "theme") return theme(msg.data)
    const waiter = pending.get(msg.id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    pending.delete(msg.id)
    if (msg.error) waiter.reject(new Error(msg.error))
    else waiter.resolve(msg.result)
  })
  window.magpie = {
    ready: call("hello").then(theme),
    options: {
      get: () => call("options.get"),
      set: options => call("options.set", { options })
    }
  }
})()
