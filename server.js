// Keep It Alive — a tiny self-hosted dashboard for an InstaBox sandbox.
// Zero runtime dependencies: Node 20+ only, so it installs on a 1 GB VPS in seconds.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { accessToken, getConfig, publicConfig, saveConfig, tokenMatches, clampInterval } from './lib/store.js'
import { execOnMachine, listMachines } from './lib/instabox.js'
import {
  getMachineCache,
  pingNow,
  refreshNow,
  restartSchedulerWithNewInterval,
  snapshot,
  startScheduler,
} from './lib/pinger.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'
const STARTED = Date.now()

// --- startup token -----------------------------------------------------------
const token = accessToken({ create: true })
if (!token) {
  console.error('[fatals] could not establish an access token')
  process.exit(1)
}
if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !process.env.ACCESS_TOKEN) {
  console.error(
    `[fatal] refusing to listen on ${HOST} without an explicit ACCESS_TOKEN.\n` +
      '        Set ACCESS_TOKEN in .env, or keep HOST=127.0.0.1 and use an SSH tunnel.'
  )
  process.exit(1)
}

// --- helpers -----------------------------------------------------------------
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type })
  res.end(payload)
}

function authorized(req, url) {
  const header = req.headers['x-access-token']
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  return tokenMatches(String(header || bearer || url.searchParams.get('token') || ''))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 32 * 1024) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('invalid JSON body')
  }
}

function uptimeText(ms) {
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${d}d ${h}h ${m}m`
}

// --- routes ------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const p = url.pathname
  const method = req.method || 'GET'

  try {
    // Public: the page shell, and a liveness probe for the VPS itself.
    if (method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'))
      return send(res, 200, html, 'text/html; charset=utf-8')
    }
    if (method === 'GET' && p === '/api/health') {
      return send(res, 200, { ok: true, uptime: uptimeText(Date.now() - STARTED) })
    }

    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' })
    if (!authorized(req, url)) return send(res, 401, { error: 'unauthorized' })

    if (method === 'GET' && p === '/api/state') {
      await refreshNow()
      return send(res, 200, {
        config: publicConfig(),
        ...snapshot(),
        uptime: uptimeText(Date.now() - STARTED),
        tokenSource: process.env.ACCESS_TOKEN ? 'env' : 'file',
      })
    }

    if (method === 'POST' && p === '/api/config') {
      const body = await readJson(req)
      const patch = {}
      if (typeof body.publicUrl === 'string') patch.publicUrl = body.publicUrl.trim()
      if (typeof body.machineId === 'string') patch.machineId = body.machineId.trim()
      // An empty apiKey means "keep the stored one"; a value replaces it.
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) patch.apiKey = body.apiKey.trim()
      if (body.clearKey === true) patch.apiKey = ''
      if (body.intervalSeconds !== undefined) patch.intervalSeconds = clampInterval(body.intervalSeconds)

      const next = saveConfig(patch)
      restartSchedulerWithNewInterval(next.intervalSeconds)
      await refreshNow()
      return send(res, 200, { ok: true, config: publicConfig(next) })
    }

    if (method === 'POST' && p === '/api/ping') {
      const result = await pingNow()
      return send(res, 200, { ok: true, result, ...snapshot() })
    }

    if (method === 'POST' && p === '/api/refresh') {
      await refreshNow()
      return send(res, 200, snapshot())
    }

    if (method === 'POST' && p === '/api/machines') {
      const cfg = getConfig()
      const body = await readJson(req).catch(() => ({}))
      const key = (body.apiKey && String(body.apiKey).trim()) || cfg.apiKey
      if (!key) return send(res, 400, { error: 'no API key' })
      const machines = await listMachines(key)
      return send(res, 200, {
        machines: machines.map((m) => ({
          id: m.id,
          name: m.name,
          state: m.state,
          vcpus: m.spec?.vcpus ?? null,
          memMiB: m.spec?.memMiB ?? null,
        })),
      })
    }

    if (method === 'POST' && p === '/api/restart-bot') {
      const cfg = getConfig()
      if (!cfg.apiKey || !cfg.machineId) return send(res, 400, { error: 'API key and machine id required' })
      const body = await readJson(req).catch(() => ({}))
      const pattern = typeof body.pattern === 'string' && body.pattern.trim() ? body.pattern.trim() : 'node index.js'
      const out = await execOnMachine(cfg.apiKey, cfg.machineId, `pkill -f "${pattern.replace(/"/g, '')}" 2>&1; echo exit=$?`)
      return send(res, 200, {
        ok: true,
        stdout: String(out?.stdout || '').slice(-500),
        exitCode: out?.exitCode ?? null,
      })
    }

    return send(res, 404, { error: 'not found' })
  } catch (err) {
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500
    console.error('[error]', err?.message || err)
    return send(res, status, {
      error: err?.message || 'internal error',
      code: err?.code || null,
      retryAfterSeconds: err?.retryAfterSeconds ?? null,
    })
  }
})

server.listen(PORT, HOST, () => {
  const cfg = getConfig()
  console.log('')
  console.log('  Keep It Alive')
  console.log(`  listening   http://${HOST}:${PORT}`)
  console.log(`  access token ${process.env.ACCESS_TOKEN ? '(from ACCESS_TOKEN)' : token}`)
  console.log(`  target      ${cfg.publicUrl || '(not configured yet — open the dashboard)'}`)
  console.log(`  interval    every ${cfg.intervalSeconds}s`)
  if (HOST === '127.0.0.1') {
    console.log('')
    console.log('  Bound to loopback. From your laptop:')
    console.log(`    ssh -L ${PORT}:127.0.0.1:${PORT} user@this-vps`)
    console.log(`    then open http://127.0.0.1:${PORT}`)
  }
  console.log('')
  startScheduler()
})

// Surface the state we actually know, rather than pretending pings outrank limits.
process.on('SIGTERM', () => {
  const m = getMachineCache()
  if (m) console.log(`[exit] last known machine state: ${m.state}`)
  process.exit(0)
})
