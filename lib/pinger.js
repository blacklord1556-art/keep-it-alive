// The keep-alive loop.
//
// Each tick reads the machine, then takes exactly one action based on its state:
//
//   running  -> request the bot's /health. Port traffic counts as *use* on the
//               free plan, which is what grows the run from 120 toward 480 minutes.
//   paused   -> POST /wake when the machine paused itself (autoSuspendedAt set),
//               otherwise POST /resume, then follow the operation.
//   stopped  -> POST /start, then follow the operation.
//   cooldown -> do nothing and say when it ends. Every wake/start/resume is refused
//               with 409 machine_cooldown until then, so retrying is pure noise.
//
// On the API-key requirement: wake, resume and start all need the key, which is why
// the dashboard asks for one. The /health request does not, but it is what extends
// the run — see the README section "Why both calls".
import crypto from 'node:crypto'
import { getConfig, saveConfig } from './store.js'
import {
  getMachine,
  resumeMachine,
  startMachine,
  summarizeMachine,
  wakeMachine,
  waitForOperation,
} from './instabox.js'

const MAX_LOG = 200
const log = []
let timer = null
let machineCache = null
let lastMachineAt = 0

export const stats = {
  startedAt: Date.now(),
  cycles: 0,
  pings: 0,
  ok: 0,
  fail: 0,
  wakes: 0,
  resumes: 0,
  starts: 0,
  cooldownSkips: 0,
  lastAt: null,
  lastOkAt: null,
  lastStatus: null,
  lastLatencyMs: null,
  lastError: null,
  lastAction: null, // { kind, at, detail, ok }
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

function markAction(kind, detail, ok = true) {
  stats.lastAction = { kind, at: Date.now(), detail, ok }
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

/**
 * Pure decision function — no network, so it can be tested directly.
 * Returns { action, reason, secondsLeft? }.
 */
export function decide(machine, now = Date.now()) {
  if (!machine) return { action: 'skip', reason: 'machine state unknown' }

  const cooldown = machine.cooldownUntil ? new Date(machine.cooldownUntil).getTime() : 0
  if (cooldown && cooldown > now) {
    return {
      action: 'cooldown',
      reason: `max-run cooldown until ${new Date(cooldown).toISOString()}`,
      secondsLeft: Math.round((cooldown - now) / 1000),
    }
  }

  switch (machine.state) {
    case 'running':
      // Ping to prove the bot answers, and to register use (extends the free run).
      return { action: 'ping', reason: 'running' }
    case 'paused':
    case 'suspended':
      return machine.autoSuspendedAt
        ? { action: 'wake', reason: 'idle-suspended (paused itself)' }
        : { action: 'resume', reason: 'paused by request, needs resume' }
    case 'stopped':
      return { action: 'start', reason: 'stopped' }
    case 'starting':
    case 'resuming':
    case 'stopping':
    case 'pausing':
    case 'creating':
      return { action: 'wait', reason: `state is ${machine.state}` }
    default:
      return { action: 'skip', reason: `unhandled state ${machine.state}` }
  }
}

async function httpPing(url) {
  const started = Date.now()
  stats.pings += 1
  stats.lastAt = started
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'keep-it-alive/1.1' },
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    })
    const body = (await res.text()).slice(0, 160)
    const ms = Date.now() - started
    stats.lastStatus = res.status
    stats.lastLatencyMs = ms
    stats.lastError = null
    if (res.ok) {
      stats.ok += 1
      stats.lastOkAt = started
      stats.consecutiveFails = 0
      push('ok', `health 200 in ${ms} ms${body ? ` — ${body}` : ''}`)
      return { ok: true, status: res.status, ms }
    }
    stats.fail += 1
    stats.consecutiveFails += 1
    push('warn', `health HTTP ${res.status} in ${ms} ms — bot may be down inside a live machine`)
    return { ok: false, status: res.status, ms }
  } catch (err) {
    const ms = Date.now() - started
    stats.fail += 1
    stats.consecutiveFails += 1
    stats.lastLatencyMs = ms
    stats.lastError = err?.name === 'TimeoutError' ? 'timeout after 20s' : String(err?.message || err)
    push('err', `health ping failed: ${stats.lastError}`)
    return { ok: false, error: stats.lastError }
  }
}

async function readMachine(cfg) {
  if (!cfg.apiKey || !cfg.machineId) return { machine: null, error: null }
  try {
    const m = await getMachine(cfg.apiKey, cfg.machineId)
    return { machine: m, error: null }
  } catch (err) {
    return { machine: null, error: err }
  }
}

/**
 * One full cycle: read, decide, act. This is what the timer calls and what the
 * "Ping now" button triggers.
 */
export async function reconcile({ quiet = false } = {}) {
  const cfg = getConfig()
  stats.cycles += 1

  if (!cfg.machineId || !cfg.apiKey) {
    if (!quiet) push('warn', 'Add an API key and machine before the API pings can run.')
    // Still try the plain health request if a URL is configured.
    const url = healthUrl(cfg.publicUrl)
    if (url) return { action: 'ping', result: await httpPing(url) }
    return { action: 'skip', reason: 'not configured' }
  }

  const { machine, error } = await readMachine(cfg)

  if (error) {
    const detail = error.status ? `HTTP ${error.status} ${error.code || ''}`.trim() : error.message
    if (error.status === 409 && error.code === 'machine_cooldown') {
      stats.cooldownSkips += 1
      push('warn', `cooldown active — retry in ${error.retryAfterSeconds ?? '?'}s`)
      markAction('cooldown', detail, false)
      return { action: 'cooldown', secondsLeft: error.retryAfterSeconds }
    }
    push('err', `machine read failed: ${detail}`)
    markAction('error', detail, false)
    return { action: 'error', error: detail }
  }

  const next = summarizeMachine(machine)
  const prev = machineCache
  machineCache = next
  lastMachineAt = Date.now()

  if (prev && prev.state !== next.state) push('info', `state ${prev.state} -> ${next.state}`)
  if (prev && prev.runStartedAt !== next.runStartedAt) push('info', `new run window ${next.runStartedAt}`)

  const decision = decide(next)

  if (decision.action === 'ping') {
    const url = healthUrl(cfg.publicUrl)
    if (!url) {
      if (!quiet) push('warn', 'Running, but no public URL set — cannot verify the bot answers.')
      markAction('ping', 'no url', false)
      return { action: 'ping', result: null }
    }
    const result = await httpPing(url)
    markAction('ping', result.ok ? `200 in ${result.ms} ms` : result.error || `HTTP ${result.status}`, result.ok)
    return { action: 'ping', result }
  }

  if (decision.action === 'cooldown') {
    stats.cooldownSkips += 1
    const mins = Math.ceil((decision.secondsLeft || 0) / 60)
    push('warn', `${decision.reason} — ~${mins} min left, not retrying`)
    markAction('cooldown', `${mins} min left`, true)
    return decision
  }

  if (decision.action === 'wait') {
    push('info', `${decision.reason} — allowing it to finish`)
    markAction('wait', decision.reason, true)
    return decision
  }

  if (decision.action === 'wake') {
    try {
      const m = await wakeMachine(cfg.apiKey, cfg.machineId)
      stats.wakes += 1
      machineCache = summarizeMachine(m) || machineCache
      push('info', `wake sent — ${decision.reason}`)
      markAction('wake', 'machine resumed', true)
    } catch (err) {
      const detail = `${err.status || ''} ${err.code || err.message}`.trim()
      push('err', `wake failed: ${detail}`)
      markAction('wake', detail, false)
    }
    return decision
  }

  if (decision.action === 'resume' || decision.action === 'start') {
    try {
      const op = decision.action === 'resume'
        ? await resumeMachine(cfg.apiKey, cfg.machineId)
        : await startMachine(cfg.apiKey, cfg.machineId)
      if (decision.action === 'resume') stats.resumes += 1
      else stats.starts += 1
      push('info', `${decision.action} accepted (operation ${op?.id || '?'}) — following it`)
      const settled = op?.id ? await waitForOperation(cfg.apiKey, op.id, { timeoutMs: 75000 }) : null
      if (settled?.ok) {
        push('ok', `${decision.action} succeeded`)
        markAction(decision.action, 'succeeded', true)
      } else if (settled?.timedOut) {
        push('warn', `${decision.action} still running server-side — it will appear in the next state read`)
        markAction(decision.action, 'still running', true)
      } else {
        const e = settled?.error?.code || settled?.operation?.state || 'unknown'
        push('err', `${decision.action} failed: ${e}`)
        markAction(decision.action, `failed: ${e}`, false)
      }
    } catch (err) {
      const detail = `${err.status || ''} ${err.code || err.message}`.trim()
      push('err', `${decision.action} failed: ${detail}`)
      markAction(decision.action, detail, false)
    }
    return decision
  }

  if (!quiet) push('info', `nothing to do — ${decision.reason}`)
  markAction('skip', decision.reason, true)
  return decision
}

export async function pingNow() {
  const r = await reconcile({ quiet: true })
  stats.nextPingAt = Date.now() + getConfig().intervalSeconds * 1000
  return r
}

export async function refreshNow() {
  const cfg = getConfig()
  if (!cfg.apiKey || !cfg.machineId) return null
  try {
    const m = await getMachine(cfg.apiKey, cfg.machineId)
    machineCache = summarizeMachine(m)
    lastMachineAt = Date.now()
    return machineCache
  } catch {
    return null
  }
}

export function startScheduler() {
  stopScheduler()
  const cfg = getConfig()
  const ms = cfg.intervalSeconds * 1000
  stats.nextPingAt = Date.now() + ms
  timer = setInterval(() => {
    reconcile().catch((err) => push('err', `cycle crashed: ${err.message}`))
    stats.nextPingAt = Date.now() + ms
  }, ms)
  timer.unref?.()
  push('info', `scheduler started — one API cycle every ${cfg.intervalSeconds}s`)
  reconcile().catch(() => {})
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

/** Lease helper kept for callers that want it; not used by the scheduler. */
export function leaseId() {
  return crypto.createHash('sha1').update('keep-it-alive').digest('hex').slice(0, 12)
}
