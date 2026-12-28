import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('package.json declares a Magpie sidebar page', () => {
  const page = pkg.magpie.page
  assert.ok(page, 'magpie.page is missing')
  assert.equal(page.file, 'page/index.html')
  assert.equal(page.icon, 'page/icon.svg')
  assert.ok(pkg.files.includes('page'), 'page folder must be in files so it is packed')
})

test('page files exist and are non-empty', () => {
  for (const f of ['page/index.html', 'page/icon.svg', 'page/styles.css', 'page/compare.js', 'page/app.js']) {
    assert.ok(fs.statSync(path.join(root, f)).size > 0, f + ' is missing')
  }
})

test('page loads the magpie bridge and its own script (no inline script under page CSP)', () => {
  const html = fs.readFileSync(path.join(root, 'page/index.html'), 'utf8')
  const js = fs.readFileSync(path.join(root, 'page/app.js'), 'utf8')
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
  assert.match(html, /<script src="compare\.js"><\/script>\s*<script src="app\.js">/)
  assert.match(html, /<script src="app\.js"><\/script>/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /role="radiogroup" aria-labelledby="modeTitle"/)
  assert.deepEqual([...html.matchAll(/name="orderMode" value="(\w+)"/g)].map(m => m[1]),
    ['weighted', 'account', 'adaptive'])
  for (const key of ['adaptiveProfile', 'accountRecovery']) {
    assert.ok(html.includes('for="' + key + '"'))
    assert.ok(html.includes('select id="' + key + '"'))
  }
  assert.match(js, /magpie\.options\.set\(/)
  assert.match(js, /"account"/)
  assert.match(js, /"weighted"/)
  for (const key of Object.keys(pkg.magpie.options)) {
    assert.ok(js.includes(key), 'page does not mention option ' + key)
  }
  for (const [key, value] of Object.entries(pkg.magpie.options)) {
    if (key !== 'orderMode') assert.ok(js.includes(String(value)), 'page is missing default for ' + key)
  }
})

test('routing and comparison tabs identify their panels and load local styles', () => {
  const html = fs.readFileSync(path.join(root, pkg.magpie.page.file), 'utf8')
  assert.match(html, /<link rel="stylesheet" href="styles\.css">/)
  for (const name of ['settings', 'compare']) {
    const tab = html.match(new RegExp('<button[^>]*id="' + name + 'Tab"[^>]*>'))[0]
    const panel = html.match(new RegExp('<section[^>]*id="' + name + 'Panel"[^>]*>'))[0]
    assert.ok(tab.includes('role="tab"') && tab.includes('aria-controls="' + name + 'Panel"'))
    assert.ok(panel.includes('role="tabpanel"') && panel.includes('aria-labelledby="' + name + 'Tab"'))
    assert.equal(tab.includes('aria-selected="true"'), name === 'settings')
    assert.equal(panel.includes(' hidden'), name === 'compare')
  }
  assert.match(html, /id="saveBtn" disabled/)
})
