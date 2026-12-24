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
  for (const f of ['page/index.html', 'page/icon.svg', 'page/app.js']) {
    assert.ok(fs.statSync(path.join(root, f)).size > 0, f + ' is missing')
  }
})

test('page loads the magpie bridge and its own script (no inline script under page CSP)', () => {
  const html = fs.readFileSync(path.join(root, 'page/index.html'), 'utf8')
  const js = fs.readFileSync(path.join(root, 'page/app.js'), 'utf8')
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
  assert.match(html, /<script src="app\.js"><\/script>/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /id="orderSwitch" role="switch"/)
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
