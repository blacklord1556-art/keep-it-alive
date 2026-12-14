// Keep It Alive — a tiny self-hosted dashboard for InstaBox sandboxes.
// Zero runtime dependencies: Node 20+ only, so it installs in seconds on a 1 GB
// VPS or inside a Pterodactyl container.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { accessToken, getConfig, publicConfig, saveConfig, tokenMatches, tokenEnvName, clampInterval } from './lib/store.js'
import { execOnMachine, listMachines } from './lib/instabox.js'
import { settingsFileInfo } from './lib/settings.js'
import { c, configureColor, stateStyle } from './lib/color.js'
import {
  pingNow,
  refreshNow,
  reloadSettings,
  restartSchedulerWithNewInterval,
  runtimeTarget,
  snapshot,
  startScheduler,
  syncTargets,
} from './lib/pinger.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const STARTED = Date.now()

// Pterodactyl/Wings hands the allocated port in SERVER_PORT and expects the
// process to listen on all interfaces inside the container. A VPS bind stays on
// loopback by default, reached over an SSH tunnel.
const PANEL = Boolean(process.env.SERVER_PORT) || process.env.PANEL === '1'
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 8787)
const HOST = process.env.HOST || (PANEL ? '0.0.0.0' : '127.0.0.1')

// Colours for the console: TTY or panel by default, COLOR=always/never to force.
configureColor({ panel: PANEL })

// --- startup token -----------------------------------------------------------
// On loopback the token comes from data/token.txt (printed on first run). On a
// public bind the token is mandatory: if none was supplied one is generated now,
// because refusing to boot inside a panel container just loops the restart.
let token = accessToken({ create: true })
if (!token) {
  console.error('[fatal] could not establish an access token')
  process.exit(1)
}
if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !tokenEnvName()) {
  console.log('')
  console.log('  No DASHBOARD_TOKEN set, and this is not a loopback bind.')
  console.log(`  Using the token in data/token.txt: ${token}`)
  console.log('  Set DASHBOARD_TOKEN in the panel/env vars to pin it there instead.')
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
    // Public: the page shell, and a liveness probe for the host itself.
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
        tokenSource: tokenEnvName() || 'file',
        panel: PANEL,
      })
    }

    if (method === 'POST' && p === '/api/reload-settings') {
      const meta = await reloadSettings()
      await refreshNow()
      return send(res, 200, { ok: true, meta, ...snapshot() })
    }

    if (method === 'POST' && p === '/api/config') {
      const meta = snapshot()
      if (meta.source === 'settings.js') {
        return send(res, 409, {
          error:
            'This instance is driven by settings.js. Edit that file, then press "Reload settings".',
          source: 'settings.js',
          file: settingsFileInfo().file,
        })
      }
      const body = await readJson(req)
      const patch = {}
      if (typeof body.publicUrl === 'string') patch.publicUrl = body.publicUrl.trim()
      if (typeof body.machineId === 'string') patch.machineId = body.machineId.trim()
      // An empty apiKey means "keep the stored one"; a value replaces it.
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) patch.apiKey = body.apiKey.trim()
      if (body.clearKey === true) patch.apiKey = ''
      if (body.intervalSeconds !== undefined) patch.intervalSeconds = clampInterval(body.intervalSeconds)

      const next = saveConfig(patch)
      await restartSchedulerWithNewInterval(next.intervalSeconds)
      await refreshNow()
      return send(res, 200, { ok: true, config: publicConfig(next) })
    }

    if (method === 'POST' && p === '/api/ping') {
      const body = await readJson(req).catch(() => ({}))
      const result = await pingNow(typeof body.id === 'string' ? body.id : undefined)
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
      const body = await readJson(req).catch(() => ({}))
      const target = body.id ? runtimeTarget(String(body.id)) : null
      const cfg = getConfig()
      const apiKey = target?.apiKey || cfg.apiKey
      const machineId = target?.machineId || cfg.machineId
      if (!apiKey || !machineId) return send(res, 400, { error: 'API key and machine id required' })
      const pattern = typeof body.pattern === 'string' && body.pattern.trim() ? body.pattern.trim() : 'node index.js'
      const out = await execOnMachine(apiKey, machineId, `pkill -f "${pattern.replace(/"/g, '')}" 2>&1; echo exit=$?`)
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

server.listen(PORT, HOST, async () => {
  // Read settings.js first so the banner can list the boxes, then start the timer.
  // Otherwise the first "watching …" lines print above the banner.
  await syncTargets({ force: true, quiet: true })
  const meta = snapshot()
  const sf = settingsFileInfo()

  // Labels dim, values plain, so a wall of text still reads at a glance.
  const row = (label, value, style) =>
    console.log(`  ${c(label.padEnd(13), 'dim')}${style ? c(value, ...style) : value}`)

  console.log('')
  console.log(`  ${c('Keep It Alive', 'bold', 'cyan')}${PANEL ? c('  ·  panel mode', 'grey') : ''}`)
  row('listening', `http://${HOST}:${PORT}`)
  row('access token', tokenEnvName() ? `(from ${tokenEnvName()})` : token,
    tokenEnvName() ? ['grey'] : ['yellow'])
  row('boxes', `${meta.count} from ${meta.source}`, meta.count ? ['green'] : ['red'])
  if (sf.exists && meta.source !== 'settings.js' && meta.settingsErrors.length === 0) {
    row('settings.js', c(`found but declared no servers: ${sf.file}`, 'yellow'))
  }
  for (const err of meta.settingsErrors) row('settings.js', c(err, 'red'))
  // With 100 boxes the banner would scroll the useful lines away, so cap it.
  const shown = meta.servers.slice(0, 10)
  for (const s of shown) {
    console.log(`  ${c('-', 'grey')} ${c(s.name.padEnd(14), 'cyan')} ${c(s.machineId || '(no machine)', 'grey')}  ${c(`every ${s.intervalSeconds}s`, 'dim')}`)
  }
  if (meta.servers.length > shown.length) {
    console.log(`  ${c('-', 'grey')} ${c(`… and ${meta.servers.length - shown.length} more`, 'dim')} ${c('on the dashboard', 'grey')}`)
  }
  row('ready', 'dashboard is up', ['green', 'bold'])
  if (!PANEL && HOST === '127.0.0.1') {
    console.log('')
    console.log(`  ${c('Bound to loopback. From your laptop:', 'dim')}`)
    console.log(`    ${c(`ssh -L ${PORT}:127.0.0.1:${PORT} user@this-host`, 'cyan')}`)
    console.log(`    ${c(`then open http://127.0.0.1:${PORT}`, 'cyan')}`)
  }
  console.log('')
  await startScheduler()
})

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    const s = snapshot()
    const seen = s.servers
      .map((x) => `${c(x.name, 'cyan')}=${c(x.machine?.state || '?', ...stateStyle(x.machine?.state))}`)
      .join(' ')
    console.log(`${c(`[exit] ${sig}`, 'dim')} — ${s.count} box(es) last seen: ${seen}`)
    process.exit(0)
  })
}
