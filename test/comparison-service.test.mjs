import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import service, { listen, pageHandler } from '../comparison-service.js'
import comparison from '../page/compare.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const { port, option } = pkg.magpie.page.service
const host = '127.0.0.1:' + port
const since = Date.parse('2026-01-02T00:00:00Z')

test('the sidebar version matches the package version', () => {
  const source = readFileSync(new URL('../page/app.js', import.meta.url), 'utf8')
  assert.equal(source.match(/const VERSION = "([^"]+)"/)[1], pkg.version)
})

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'auto-health-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const handler = pageHandler(directory, port)
  const get = path => handler(new Request('http://' + host + path, { headers: { host } }))
  const html = await (await get('/')).text()
  const key = html.match(/src="service-bridge.js" data-key="([^"]+)"/)[1]
  const report = (query = 'since=' + since + '&days=1', body = key, headers = {}) => handler(
    new Request('http://' + host + '/?' + query, {
      method: 'POST', body, headers: { host, origin: 'null', ...headers }
    })
  )
  return { directory, get, html, report }
}

test('the packaged service hosts the settings page and only its declared assets', async t => {
  assert.equal(option, 'comparisonPort')
  assert.ok(pkg.files.includes(pkg.main.slice(2)))
  const { html, get, report } = await fixture(t)
  assert.doesNotMatch(html, /_magpie\/bridge/)
  for (const path of ['app.js', 'service-bridge.js', 'compare.js', 'icon.svg', 'styles.css']) {
    assert.equal((await get('/' + path)).status, 200)
  }
  for (const path of ['usage.jsonl', 'package.json', 'comparison-service.js']) {
    assert.equal((await get('/' + path)).status, 404)
  }
  assert.equal((await get('/')).headers.get('Access-Control-Allow-Origin'), null)
  assert.equal((await report()).status, 404)
  assert.equal((await report(undefined, 'invalid')).status, 403)
  for (const headers of [{ origin: 'https://example.org' }, { host: 'example.org' }]) {
    assert.equal((await report(undefined, undefined, headers)).status, 403)
  }
  for (const query of ['days=1', 'since=10&days=2', 'since=NaN&days=7', 'days=30&since=' + (Date.now() + 60000)]) {
    assert.equal((await report(query)).status, 400)
  }
})

function mockBun(t, serve) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Bun')
  Object.defineProperty(globalThis, 'Bun', { configurable: true, writable: true, value: { serve } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Bun', original)
    else delete globalThis.Bun
  })
}

test('an available comparison port binds once without changing server options', async t => {
  const handler = () => new Response()
  const server = { port: 35123 }
  let calls = 0
  mockBun(t, options => {
    calls++
    assert.deepEqual(options, { hostname: '127.0.0.1', port: 35123, maxRequestBodySize: 128, fetch: handler })
    return server
  })
  assert.equal(await listen(35123, handler), server)
  assert.equal(calls, 1)
})

test('the service retries the configured comparisonPort and reuses its page handler', async t => {
  const { directory } = await fixture(t)
  const calls = []
  mockBun(t, options => {
    calls.push(options)
    if (calls.length <= 2) throw Object.assign(new Error('Port in use'), { code: 'EADDRINUSE' })
    return { port: options.port }
  })
  assert.deepEqual(await service.server({ directory }, { comparisonPort: 35123 }), {})
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.deepEqual(call, { hostname: '127.0.0.1', port: 35123, maxRequestBodySize: 128, fetch: calls[0].fetch })
  }
  const response = await calls[0].fetch(new Request('http://127.0.0.1:35123/', { headers: { host: '127.0.0.1:35123' } }))
  assert.equal(response.status, 200)
  assert.match(await response.text(), /service-bridge\.js/)
})

test('persistent EADDRINUSE has a bounded retry and an actionable error with its cause', async t => {
  const cause = Object.assign(new Error('Port in use'), { code: 'EADDRINUSE' })
  let calls = 0
  mockBun(t, () => { calls++; throw cause })
  const started = performance.now()
  await assert.rejects(listen(35124, () => new Response(), { intervalMs: 5, timeoutMs: 100 }), error => {
    assert.match(error.message, /127\.0\.0\.1:35124 within 100ms; set comparisonPort/)
    assert.equal(error.cause, cause)
    return true
  })
  assert.ok(calls > 1)
  assert.ok(performance.now() - started >= 100)
})

test('non-address-in-use failures are propagated immediately without retry', async t => {
  let cause
  let calls = 0
  mockBun(t, () => { calls++; throw cause })
  for (const error of [Object.assign(new Error('Permission denied'), { code: 'EACCES' }), new RangeError('Invalid port')]) {
    cause = error
    calls = 0
    await assert.rejects(listen(35125, () => new Response()), error => error === cause)
    assert.equal(calls, 1)
  }
})

test('automatic comparison matches a local file, refreshes on append and returns aggregates only', async t => {
  const { directory, report } = await fixture(t)
  const row = (time, ttft) => JSON.stringify({
    t: new Date(time).toISOString(), status: 200, req: '分组', served: 'model',
    ttft_ms: ttft, ms: 3000, out: 100, session: 'private-session', provider: 'private-provider'
  })
  const log = Array.from({ length: 20 }, (_, i) => [row(since - i - 1, 2000), row(since + i, 1000)]).flat()
  const path = join(directory, 'usage.jsonl')
  await writeFile(path, 'bad\n' + log.slice(0, -1).join('\n'))
  const before = await (await report()).json()
  assert.equal(before.groups[0].metrics[0].gain, null)
  const content = 'bad\n' + log.join('\n')
  await writeFile(path, content)
  const response = await report()
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'null')
  const result = await response.json()
  assert.deepEqual(result, await comparison.report(new Blob([content]), since, 86400000))
  assert.equal(result.invalid, 1)
  assert.equal(result.groups[0].metrics[0].gain, 50)
  assert.deepEqual(Object.keys(result.groups[0]).sort(), ['metrics', 'model', 'request'])
  assert.doesNotMatch(JSON.stringify(result), /private-|ttft_ms|"rate"/)
})

function createElement(tag, id = '') {
  const attrs = new Map()
  const listeners = new Map()
  const classes = new Set()
  const el = {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    tabIndex: 0,
    textContent: '',
    title: '',
    className: '',
    htmlFor: '',
    min: '',
    max: '',
    step: '',
    type: '',
    selectedIndex: 0,
    children: [],
    options: [],
    dataset: {},
    style: { setProperty() {} },
    content: { firstElementChild: null },
    classList: {
      add: c => classes.add(c),
      remove: c => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') el.id = String(v) },
    getAttribute(k) { return attrs.get(k) ?? null },
    removeAttribute(k) { attrs.delete(k) },
    appendChild(child) { el.children.push(child); return child },
    append(...nodes) { el.children.push(...nodes) },
    replaceChildren(...nodes) { el.children = nodes; if (tag === 'select') el.options = [] },
    add(option) { el.options.push(option); if (el.options.length === 1) el.value = option.value },
    closest() { return null },
    focus() {},
    click() { el.dispatch('click') },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn({ target: el, preventDefault() {}, ...event })
    },
    querySelector(sel) {
      if (sel === 'h3') return el._h3
      if (sel === 'strong') return el._strong
      if (sel === '.sample-count') return el._count
      return createElement('div')
    },
    querySelectorAll(sel) {
      if (sel === 'b') return el._b || []
      if (sel === '.metric-line span') return el._spans || []
      if (sel === '.compare-track > div') return el._bars || []
      return []
    },
    cloneNode() {
      const card = createElement('article')
      card._h3 = createElement('h3')
      card._strong = createElement('strong')
      card._count = createElement('p')
      card._b = [createElement('b'), createElement('b')]
      card._spans = [createElement('span'), createElement('span')]
      card._bars = [createElement('div'), createElement('div')]
      return card
    },
    get valueAsNumber() { return el.value === '' ? NaN : Number(el.value) },
  }
  return el
}

async function mountApp({ getHandler, savedOptions, onSave, windowName, replace, location }) {
  const html = await (await getHandler()(new Request('http://' + host + '/', { headers: { host } }))).text()
  const key = html.match(/src="service-bridge.js" data-key="([^"]+)"/)[1]
  const bridgeSrc = readFileSync(new URL('../page/service-bridge.js', import.meta.url), 'utf8')
  const appSrc = readFileSync(new URL('../page/app.js', import.meta.url), 'utf8')
  const els = new Map()
  const el = (id, tag = 'div') => {
    if (!els.has(id)) els.set(id, createElement(tag, id))
    return els.get(id)
  }
  for (const id of ['settingsTab', 'compareTab']) el(id, 'button').setAttribute('aria-controls', id.replace('Tab', 'Panel'))
  el('comparePanel').hidden = true
  el('settingsPanel').hidden = false
  el('compareDays', 'select').options = [{ value: '1' }, { value: '7' }, { value: '30' }]
  el('compareDays').value = '1'
  el('adaptiveProfile', 'select').options = [{ value: 'fast' }, { value: 'balanced' }, { value: 'stable' }]
  el('accountRecovery', 'select').options = [{ value: 'immediate' }, { value: 'stable' }, { value: 'sticky' }]
  el('compareMetric').content.firstElementChild = createElement('article')
  const radios = ['weighted', 'account', 'adaptive'].map(value => {
    const r = createElement('input')
    r.type = 'radio'
    r.value = value
    r.checked = value === 'weighted'
    return r
  })
  const doc = {
    currentScript: { dataset: { key } },
    documentElement: createElement('html'),
    getElementById(id) { return els.has(id) ? els.get(id) : el(id) },
    createElement(tag) {
      const node = createElement(tag)
      if (tag === 'div') return node
      if (tag === 'input') {
        const origSet = node.setAttribute.bind(node)
        node.setAttribute = (k, v) => { origSet(k, v) }
      }
      return node
    },
    querySelectorAll(sel) {
      if (sel === 'input[name="orderMode"]') return radios
      if (sel === '[aria-invalid]') return []
      return []
    },
  }
  const origAppend = (id) => {
    const container = el(id)
    container.appendChild = child => {
      container.children.push(child)
      for (const n of [child, ...(child.children || [])]) {
        if (n.id) els.set(n.id, n)
        for (const c of n.children || []) if (c.id) els.set(c.id, c)
      }
      return child
    }
  }
  for (const id of ['recoveryFields', 'quotaFields', 'healthFields', 'speedFields', 'advancedFields']) origAppend(id)
  const win = {
    name: windowName,
    location: { protocol: 'http:', hostname: '127.0.0.1', port: String(port), pathname: '/', ...(location || {}), replace },
    addEventListener() {},
  }
  win.parent = win
  win.Option = function Option(text, value) { return { text, value } }
  const ctx = vm.createContext({
    window: win,
    document: doc,
    Option: win.Option,
    SpeedComparison: comparison,
    AbortController,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    JSON,
    Map,
    Set,
    Error,
    TypeError,
    Promise,
    setTimeout,
    clearTimeout,
    fetch: (input, init) => {
      const url = new URL(String(input), 'http://' + host + '/')
      return getHandler()(new Request(url, { ...init, headers: { host, origin: 'null', ...(init?.headers || {}) } }))
    },
  })
  vm.runInContext(bridgeSrc, ctx)
  win.magpie = {
    ready: Promise.resolve(),
    options: {
      get: async () => ({ ...savedOptions }),
      set: async next => onSave(next),
    },
  }
  vm.runInContext(appSrc, ctx)
  await new Promise(r => setImmediate(r))
  return { win, el }
}

test('comparison recovers via one-shot reload after host restart, keeps unsaved draft, and never loops', async t => {
  const { directory } = await fixture(t)
  const row = (time, ttft) => JSON.stringify({
    t: new Date(time).toISOString(), status: 200, req: 'g', served: 'm', ttft_ms: ttft, ms: 3000, out: 100
  })
  const now = Date.now()
  await writeFile(join(directory, 'usage.jsonl'),
    Array.from({ length: 20 }, (_, i) => [row(now - 90000000 - i, 2000), row(now - 1000 - i, 1000)]).flat().join('\n'))
  let handler = pageHandler(directory, port)
  const saved = { halfLifeMin: 3 }
  const redirects = []
  const first = await mountApp({
    getHandler: () => handler,
    savedOptions: saved,
    windowName: '',
    onSave: async next => {
      Object.assign(saved, next)
      handler = pageHandler(directory, port) // simulate Magpie host restart with a new key
      return { ...saved }
    },
    replace: url => redirects.push({ url, name: first.win.name }),
  })
  first.el('compareTab').click()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(first.el('compareReport').hidden, false)
  assert.equal(redirects.length, 0)

  // Save triggers simulated host restart; user then makes an unsaved edit and refreshes comparison.
  first.el('saveBtn').click()
  await new Promise(r => setTimeout(r, 20))
  first.el('f-halfLifeMin').value = '7'
  first.el('settingsPanel').dispatch('input', { target: first.el('f-halfLifeMin') })
  first.el('compareRefresh').click()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(redirects.length, 1)
  assert.equal(redirects[0].url, './')

  // Reloaded page connects to restarted host, preserves unsaved draft, and loads comparison (200).
  const secondRedirects = []
  const second = await mountApp({
    getHandler: () => handler,
    savedOptions: saved,
    windowName: redirects[0].name,
    onSave: async next => ({ ...next }),
    replace: url => secondRedirects.push(url),
  })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(second.win.name, '')
  assert.equal(second.el('f-halfLifeMin').value, '7')
  assert.equal(second.el('status').textContent, '有未保存的更改')
  assert.equal(second.el('compareReport').hidden, false)
  assert.equal(secondRedirects.length, 0)

  // If 403 persists immediately after an auto-reload, never loop and expose manual reload button.
  const thirdHandler = pageHandler(directory, port)
  const thirdRedirects = []
  const third = await mountApp({
    getHandler: () => async req => req.method === 'POST' ? new Response(null, { status: 403 }) : thirdHandler(req),
    savedOptions: saved,
    windowName: redirects[0].name,
    onSave: async next => ({ ...next }),
    replace: url => thirdRedirects.push(url),
  })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(thirdRedirects.length, 0)
  assert.equal(third.el('compareReload').hidden, false)
  assert.equal(third.el('manualLog').open, true)
})

test('comparison reload preserves Web proxy path and switches port only on direct desktop service', async t => {
  const { directory } = await fixture(t)
  const cases = [
    {
      label: 'local Magpie Web proxy',
      location: { protocol: 'http:', hostname: '127.0.0.1', port: '3430', pathname: '/_magpie/plugin/fixture/_magpie/service/' },
      savedOptions: { comparisonPort: 34783 },
      expected: './',
    },
    {
      label: 'HTTPS reverse proxy',
      location: { protocol: 'https:', hostname: 'magpie.example.com', port: '', pathname: '/_magpie/plugin/fixture/_magpie/service/' },
      savedOptions: { comparisonPort: 34783 },
      expected: './',
    },
    {
      label: 'direct desktop service with changed port',
      location: { protocol: 'http:', hostname: '127.0.0.1', port: '34783', pathname: '/' },
      savedOptions: { comparisonPort: 35001 },
      expected: 'http://127.0.0.1:35001/',
    },
  ]
  for (const c of cases) {
    const handler = pageHandler(directory, port)
    const redirects = []
    const app = await mountApp({
      getHandler: () => async req => req.method === 'POST' ? new Response(null, { status: 403 }) : handler(req),
      savedOptions: c.savedOptions,
      windowName: '',
      location: c.location,
      onSave: async next => ({ ...next }),
      replace: url => redirects.push(url),
    })
    app.el('compareTab').click()
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(redirects, [c.expected], c.label)
  }
})
