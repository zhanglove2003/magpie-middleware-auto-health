// Magpie runs this entry in its Bun plugin host, separate from the router.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import comparison from './page/compare.js'

const page = name => new URL('./page/' + name, import.meta.url)
const service = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).magpie.page.service
const types = new Map([
  ['/app.js', 'text/javascript'], ['/compare.js', 'text/javascript'],
  ['/service-bridge.js', 'text/javascript'], ['/styles.css', 'text/css'], ['/icon.svg', 'image/svg+xml']
])

function servicePort(value) {
  const n = typeof value === 'string' && /^\+?\d+$/.test(value) ? Number(value) : value
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : service.port
}

// Hold one descriptor and limit reads to its initial size, including while
// Magpie is appending or rotating the log. Never take a path from the page.
async function readUsage(directory, since, days, signal) {
  const log = await open(join(directory, 'usage.jsonl'), 'r')
  try {
    const { size } = await log.stat()
    const file = {
      size,
      slice(start, end) {
        return {
          async arrayBuffer() {
            const bytes = new Uint8Array(Math.min(end, size) - start)
            let offset = 0
            while (offset < bytes.length) {
              const { bytesRead } = await log.read(bytes, offset, bytes.length - offset, start + offset)
              if (!bytesRead) throw new Error('Log changed during read')
              offset += bytesRead
            }
            return bytes.buffer
          }
        }
      }
    }
    return await comparison.report(file, since, days * 86400000, () => !signal.aborted)
  } finally {
    await log.close()
  }
}

export function pageHandler(directory, port) {
  const key = randomUUID()
  // The service document is a sandboxed frame, with an opaque origin. Give
  // only that document the capability to request reports. No CORS on HTML.
  const html = readFileSync(page('index.html'), 'utf8')
    .replace('<script src="_magpie/bridge.js">', '<script src="service-bridge.js" data-key="' + key + '">')
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }
  const policy = [
    "sandbox allow-scripts", "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:", "connect-src 'self' http://127.0.0.1:" + port,
    "frame-ancestors 'self' wails://localhost http://wails.localhost https://wails.localhost",
    "base-uri 'none'", "form-action 'none'"
  ].join('; ')
  const json = (data, status = 200) => Response.json(data, {
    status, headers: { ...headers, 'Access-Control-Allow-Origin': 'null' }
  })
  return async request => {
    const origin = request.headers.get('origin')
    if (request.headers.get('host') !== '127.0.0.1:' + port || (origin && origin !== 'null')) {
      return new Response(null, { status: 403 })
    }
    const url = new URL(request.url)
    if (request.method === 'GET' && types.has(url.pathname)) {
      return new Response(readFileSync(page(url.pathname.slice(1))), {
        headers: { ...headers, 'Content-Type': types.get(url.pathname) }
      })
    }
    if (url.pathname !== '/') return new Response(null, { status: 404 })
    if (request.method === 'GET') {
      return new Response(html, { headers: {
        ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy
      } })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    if (origin !== 'null' || await request.text() !== key) return json(null, 403)
    const days = Number(url.searchParams.get('days'))
    const since = Number(url.searchParams.get('since'))
    if (![1, 7, 30].includes(days) || !Number.isSafeInteger(since) || since <= 0 || since > Date.now()) {
      return json(null, 400)
    }
    try {
      return json(await readUsage(directory, since, days, request.signal))
    } catch (err) {
      return json(null, err.code === 'ENOENT' ? 404 : 503)
    }
  }
}

export async function listen(port, fetch, { intervalMs = 250, timeoutMs = 8000 } = {}) {
  const deadline = performance.now() + timeoutMs
  let bindError
  for (;;) {
    if (bindError && performance.now() >= deadline) {
      throw new Error('Comparison service could not bind 127.0.0.1:' + port + ' within ' + timeoutMs +
        'ms; set comparisonPort to a free port. ' + bindError.message, { cause: bindError })
    }
    try {
      return Bun.serve({ hostname: '127.0.0.1', port, maxRequestBodySize: 128, fetch })
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
      bindError = error
      const remaining = deadline - performance.now()
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining)))
    }
  }
}

export default {
  id: 'auto-health',
  async server({ directory }, options) {
    const port = servicePort(options?.[service.option])
    await listen(port, pageHandler(directory, port))
    return {}
  }
}
