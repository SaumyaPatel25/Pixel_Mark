#!/usr/bin/env node
/**
 * stage-share — Zero-dependency, port-pinned reverse tunnel CLI for STAGE.
 *
 * Security & Robustness Guardrails:
 * - Strictly pins forwarding to http://127.0.0.1:<port> (no LAN/port pivoting).
 * - Normalizes paths and blocks directory traversal (..).
 * - Strips reviewer Cookie / Authorization headers before forwarding to localhost.
 * - Read-only (GET/HEAD/OPTIONS) by default unless --allow-writes is passed.
 * - Binary WebSocket framing ([4-byte uint32BE header_len][JSON][raw bytes]).
 */

import http from 'node:http'
import { URL } from 'node:url'

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const MAX_BODY_BYTES = 10 * 1024 * 1024

export function parseArgs(argv) {
  const args = {
    port: 3000,
    tunnel: '',
    token: '',
    server: 'http://localhost:8765',
    allowWrites: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if ((a === '--port' || a === '-p') && argv[i + 1]) {
      args.port = parseInt(argv[++i], 10)
    } else if ((a === '--tunnel' || a === '-t') && argv[i + 1]) {
      args.tunnel = argv[++i].trim()
    } else if ((a === '--token' || a === '-k') && argv[i + 1]) {
      args.token = argv[++i].trim()
    } else if ((a === '--server' || a === '-s') && argv[i + 1]) {
      args.server = argv[++i].trim().replace(/\/+$/, '')
    } else if (a === '--allow-writes') {
      args.allowWrites = true
    } else if (/^\d{2,5}$/.test(a) && i === 0) {
      args.port = parseInt(a, 10)
    }
  }
  return args
}

export function sanitizeTargetPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '/'
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath) || rawPath.startsWith('//')) {
    throw new Error('Absolute/external URLs are blocked by port-pinning')
  }
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const rawPathname = normalized.split('?')[0].split('#')[0]
  if (rawPathname.split('/').includes('..') || rawPathname.includes('\\')) {
    throw new Error('Path traversal blocked')
  }
  const parsed = new URL(normalized, 'http://127.0.0.1')
  return `${parsed.pathname}${parsed.search}`
}

export function encodeFrame(meta, bodyBuf = Buffer.alloc(0)) {
  const headerBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  const lenBuf = Buffer.allocUnsafe(4)
  lenBuf.writeUInt32BE(headerBuf.length, 0)
  return Buffer.concat([lenBuf, headerBuf, bodyBuf])
}

export function decodeFrame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  if (buf.length < 4) throw new Error('Invalid frame')
  const headerLen = buf.readUInt32BE(0)
  if (headerLen > buf.length - 4) throw new Error('Truncated frame')
  const meta = JSON.parse(buf.subarray(4, 4 + headerLen).toString('utf8'))
  const body = buf.subarray(4 + headerLen)
  return { meta, body }
}

function forwardToLocalhost(port, method, safePath, headers, bodyBuf) {
  return new Promise((resolve) => {
    const cleanHeaders = {}
    for (const [k, v] of Object.entries(headers || {})) {
      const lower = k.toLowerCase()
      if (['host', 'cookie', 'authorization', 'connection', 'content-length', 'accept-encoding'].includes(lower)) {
        continue
      }
      cleanHeaders[k] = v
    }
    cleanHeaders['host'] = `localhost:${port}`
    if (bodyBuf && bodyBuf.length > 0) {
      cleanHeaders['content-length'] = String(bodyBuf.length)
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: safePath,
        method,
        headers: cleanHeaders,
        timeout: 12000,
      },
      (res) => {
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total <= MAX_BODY_BYTES) {
            chunks.push(chunk)
          }
        })
        res.on('end', () => {
          const respHeaders = {}
          for (const [hk, hv] of Object.entries(res.headers || {})) {
            if (hk.toLowerCase() === 'set-cookie') continue
            respHeaders[hk] = Array.isArray(hv) ? hv.join(', ') : String(hv)
          }
          resolve({
            status: res.statusCode || 200,
            headers: respHeaders,
            body: Buffer.concat(chunks),
          })
        })
      }
    )

    req.on('error', (err) => {
      resolve({
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: Buffer.from(`Local server on 127.0.0.1:${port} unreachable: ${err.message}`, 'utf8'),
      })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve({
        status: 504,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: Buffer.from(`Local server on 127.0.0.1:${port} timed out`, 'utf8'),
      })
    })

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf)
    }
    req.end()
  })
}

async function startCli() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.tunnel || !opts.token) {
    console.error('Usage: node cli/stage-share/index.mjs --port 3000 --tunnel <tunnel_id> --token <connect_token> [--server http://localhost:8765]')
    process.exit(1)
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error(`Invalid port: ${opts.port}`)
    process.exit(1)
  }

  const wsBase = opts.server.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
  const wsUrl = `${wsBase}/tunnels/ws/${encodeURIComponent(opts.tunnel)}?token=${encodeURIComponent(opts.token)}`

  let stopping = false
  let activeWs = null
  let pingTimer = null

  const connect = () => {
    if (stopping) return
    console.log(`[stage-share] Connecting 127.0.0.1:${opts.port} -> ${opts.tunnel}...`)
    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    activeWs = ws

    ws.addEventListener('open', () => {
      console.log(`[stage-share] Live! Forwarding tunnel://${opts.tunnel} -> http://127.0.0.1:${opts.port}`)
      console.log(`[stage-share] Mode: ${opts.allowWrites ? 'Read/Write' : 'Read-Only (GET/HEAD/OPTIONS)'}`)
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }))
        }
      }, 20000)
    })

    ws.addEventListener('message', async (event) => {
      if (!(event.data instanceof ArrayBuffer)) return
      try {
        const { meta, body } = decodeFrame(Buffer.from(event.data))
        if (meta.type !== 'http_request') return

        const method = String(meta.method || 'GET').toUpperCase()
        if (!opts.allowWrites && !READ_ONLY_METHODS.has(method)) {
          const blocked = encodeFrame(
            {
              type: 'http_response',
              req_id: meta.req_id,
              status: 405,
              headers: { 'content-type': 'text/plain' },
            },
            Buffer.from('Write methods blocked in read-only tunnel mode (pass --allow-writes to enable)', 'utf8')
          )
          ws.send(blocked)
          return
        }

        let safePath = '/'
        try {
          safePath = sanitizeTargetPath(meta.path)
        } catch (pathErr) {
          const bad = encodeFrame(
            { type: 'http_response', req_id: meta.req_id, status: 400, headers: { 'content-type': 'text/plain' } },
            Buffer.from(pathErr.message, 'utf8')
          )
          ws.send(bad)
          return
        }

        const resp = await forwardToLocalhost(opts.port, method, safePath, meta.headers, body)
        const out = encodeFrame(
          {
            type: 'http_response',
            req_id: meta.req_id,
            status: resp.status,
            headers: resp.headers,
          },
          resp.body
        )
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(out)
        }
      } catch (err) {
        console.warn('[stage-share] Frame error:', err.message)
      }
    })

    ws.addEventListener('close', (ev) => {
      if (pingTimer) clearInterval(pingTimer)
      if (stopping || ev.code === 4401 || ev.code === 1000) {
        console.log(`[stage-share] Tunnel closed (${ev.code} ${ev.reason || ''}).`)
        process.exit(0)
      }
      console.log('[stage-share] Connection dropped; reconnecting in 2s...')
      setTimeout(connect, 2000)
    })

    ws.addEventListener('error', () => {
      // close event handles reconnect
    })
  }

  const shutdown = () => {
    stopping = true
    if (pingTimer) clearInterval(pingTimer)
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      activeWs.close(1000, 'Developer stopped CLI')
    }
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  connect()
}

// Only execute CLI loop when run directly as main script
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('index.mjs')) {
  startCli()
}
