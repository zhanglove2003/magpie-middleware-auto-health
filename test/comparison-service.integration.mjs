import assert from 'node:assert/strict'
import { listen } from '../comparison-service.js'

async function temporarilyOccupied() {
  const previous = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('previous') })
  const port = previous.port
  let server
  const release = setTimeout(() => previous.stop(true), 1200)
  const started = performance.now()
  try {
    server = await listen(port, () => new Response('current'))
    const elapsed = performance.now() - started
    assert.equal(server.port, port)
    assert.ok(elapsed >= 1000, 'binding must wait until the previous listener releases its port')
    assert.ok(elapsed < 8000, 'binding must recover within the retry window')
    assert.equal(await (await fetch('http://127.0.0.1:' + port + '/')).text(), 'current')
    console.log('PASS temporary port occupation recovered after ' + Math.round(elapsed) + 'ms')
  } finally {
    clearTimeout(release)
    await previous.stop(true)
    if (server) await server.stop(true)
  }
}

async function permanentlyOccupied() {
  const previous = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('previous') })
  const port = previous.port
  const started = performance.now()
  let unexpected
  try {
    await assert.rejects(async () => {
      unexpected = await listen(port, () => new Response('unexpected'))
    }, error => {
      assert.match(error.message, new RegExp('127\\.0\\.0\\.1:' + port + ' within 8000ms; set comparisonPort'))
      assert.equal(error.cause.code, 'EADDRINUSE')
      return true
    })
    const elapsed = performance.now() - started
    assert.ok(elapsed >= 8000 && elapsed < 12000, 'persistent occupation must fail around the 8-second deadline')
    assert.equal(await (await fetch('http://127.0.0.1:' + port + '/')).text(), 'previous')
    console.log('PASS persistent port occupation rejected after ' + Math.round(elapsed) + 'ms')
  } finally {
    await previous.stop(true)
    if (unexpected) await unexpected.stop(true)
  }
}

console.log('Runtime: Bun ' + Bun.version + ' on ' + process.platform)
await temporarilyOccupied()
await permanentlyOccupied()
