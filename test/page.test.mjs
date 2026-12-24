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
  for (const f of ['page/index.html', 'page/icon.svg']) {
    assert.ok(fs.statSync(path.join(root, f)).size > 0, f + ' is missing')
  }
})

test('page loads the magpie bridge and offers both order modes', () => {
  const html = fs.readFileSync(path.join(root, 'page/index.html'), 'utf8')
  assert.match(html, /<script src="_magpie\/bridge\.js"><\/script>/)
  assert.match(html, /magpie\.options\.set\(/)
  assert.match(html, /data-mode="weighted"/)
  assert.match(html, /data-mode="account"/)
  for (const key of Object.keys(pkg.magpie.options)) {
    assert.ok(html.includes(key), 'page does not mention option ' + key)
  }
  for (const [key, value] of Object.entries(pkg.magpie.options)) {
    if (key !== 'orderMode') assert.ok(html.includes(String(value)), 'page is missing default for ' + key)
  }
})
