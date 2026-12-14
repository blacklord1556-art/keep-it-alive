// The pinger. Two independent signals:
//
//  1. A GET to the machine's public /health URL. This is the keep-alive: a request
//     arriving on the public port counts as activity, which is what defeats the
//     idle pause. It also works as a wake-up, because a suspended machine resumes
//     when its public port is touched.
//
//  2. A read of the machine object, so the dashboard can show the real state,
//     the 480-minute run window that is actually configured, and any cooldown.
//
// What this cannot do: shorten a cooldown, or extend the maximum run time. Those
// are platform limits. Being honest about that is the point of the state panel.
import { getConfig, saveConfig } from './store.js'
import { getMachine, summarizeMachine } from './instabox.js'

const MAX_LOG = 200
const log = []
let timer = null
let machineCache = null
let lastMachineAt = 0

export const stats = {
  startedAt: Date.now(),
  pings: 0,
  ok: 0,
  fail: 0,
  lastAt: null,
  lastOkAt: null,
  lastStatus: null,
  lastLatencyMs: null,
  lastError: null,
  consecutiveFails: 0,
  nextPingAt: null,
}

function push(level, message) {
  log.push({ t: Date.now(), level, message })
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
}

export function getLog() {
  return log.slice().reverse()
}

export function getMachineCache() {
  return machineCache
}

function healthUrl(raw) {
  const base = String(raw || '').trim()
  if (!base) return null
  try {
    const u = new URL(base.includes('://') ? base : `https://${base}`)
    if (!u.pathname || u.pathname === '/') u.pathname = '/health'
    return u.toString()
  } catch {
    return null
  }
}

async function pingOnce({ quiet = false } = {}) {
  const cfg = getConfig()
  const url = healthUrl(cfg.publicUrl)
  if (!url) {
    if (!quiet) push('warn', 'No public URL configured yet — nothing to ping.')
    return { ok: false, reason: 'no_url' }
  }

  const started = Date.now()
  stats.pings += 1
  stats.lastAt = started
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'keep-it-alive/1.0' },
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    })
    const body = (await res.text()).slice(0, 200)
    const ms = Date.now() - started
    stats.lastStatus = res.status
    stats.lastLatencyMs = ms
    stats.lastError = null
    if (res.ok) {
      stats.ok += 1
      stats.lastOkAt = started
      stats.consecutiveFails = 0
      push('ok', `200 in ${ms} ms — ${body || '(empty body)'}`)
      return { ok: true, status: res.status, ms }
    }
    stats.fail += 1
    stats.consecutiveFails += 1
    push('warn', `HTTP ${res.status} in ${ms} ms`)
    return { ok: false, status: res.status, ms }
  } catch (err) {
    const ms = Date.now() - started
    stats.fail += 1
    stats.consecutiveFails += 1
    stats.lastLatencyMs = ms
    stats.lastError = err?.name === 'TimeoutError' ? 'timeout after 20s' : String(err?.message || err)
    // A hard failure usually means suspended or in cooldown, not broken code.
    push('err', `ping failed: ${stats.lastError}`)
    return { ok: false, error: stats.lastError }
  }
}

async function refreshMachine({ quiet = false } = {}) {
  const cfg = getConfig()
  if (!cfg.apiKey || !cfg.machineId) return null
  try {
    const m = await getMachine(cfg.apiKey, cfg.machineId)
    const next = summarizeMachine(m)
    const prev = machineCache
    machineCache = next
    lastMachineAt = Date.now()
    if (prev && prev.state !== next.state) push('info', `machine state ${prev.state} -> ${next.state}`)
    if (next.cooldownUntil && (!prev || prev.cooldownUntil !== next.cooldownUntil)) {
      push('warn', `cooldown active until ${next.cooldownUntil}`)
    }
    if (prev && prev.runStartedAt !== next.runStartedAt) {
      push('info', `new run window started ${next.runStartedAt}`)
    }
    return next
  } catch (err) {
    if (!quiet) push('err', `machine read failed: ${err.status ? `${err.status} ` : ''}${err.message}`)
    return null
  }
}

async function tick() {
  await pingOnce()
  await refreshMachine()
  stats.nextPingAt = Date.now() + getConfig().intervalSeconds * 1000
}

export async function pingNow() {
  const r = await pingOnce({ quiet: true })
  await refreshMachine({ quiet: true })
  stats.nextPingAt = Date.now() + getConfig().intervalSeconds * 1000
  return r
}

export async function refreshNow() {
  return refreshMachine({ quiet: true })
}

export function startScheduler() {
  stopScheduler()
  const cfg = getConfig()
  const ms = cfg.intervalSeconds * 1000
  stats.nextPingAt = Date.now() + ms
  timer = setInterval(() => {
    tick().catch((err) => push('err', `tick crashed: ${err.message}`))
  }, ms)
  timer.unref?.()
  push('info', `scheduler started — every ${cfg.intervalSeconds}s`)
  tick().catch(() => {})
}

export function stopScheduler() {
  if (timer) clearInterval(timer)
  timer = null
}

export function restartSchedulerWithNewInterval(seconds) {
  saveConfig({ intervalSeconds: seconds })
  startScheduler()
}

export function snapshot() {
  return {
    stats: { ...stats },
    machine: machineCache,
    machineAgeMs: lastMachineAt ? Date.now() - lastMachineAt : null,
    log: getLog(),
    now: Date.now(),
  }
}
