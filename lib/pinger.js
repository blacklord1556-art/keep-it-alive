// The keep-alive loop.
//
// It can watch many sandboxes at once. Each entry from settings.js (or the one
// machine entered in the dashboard when settings.js is absent) gets its own
// runtime: its own machine state, counters, interval and next-due time.
//
// Per cycle, for each box: read the machine, then take exactly one action based
// on its state:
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
// each entry carries one. The /health request does not, but it is what extends the
// run — see the README section "Why both calls".
import crypto from 'node:crypto'
import { clampInterval, getConfig, saveConfig } from './store.js'
import { loadSettings, settingsFileInfo } from './settings.js'
import { c, levelStyle } from './color.js'
import {
  getMachine,
  resumeMachine,
  startMachine,
  summarizeMachine,
  wakeMachine,
  waitForOperation,
} from './instabox.js'

const MAX_LOG = 500
const MAX_RUNTIME_LOG = 120
const log = []
const runtimes = new Map()
let timer = null
let settingsCache = null
let settingsMtime = -1

function push(level, name, message, { mirror = null } = {}) {
  log.push({ t: Date.now(), level, name: name || null, message })
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)

  // Mirror to stdout, because on a Pterodactyl panel the console is often the only
  // view. Routine "health 200" lines are skipped — at 5-minute intervals across many
  // boxes they would bury everything else — except a periodic heartbeat, so the
  // console visibly proves it is still alive. State changes, actions and errors show.
  const routine = level === 'ok' && message.startsWith('health ')
  const show = mirror === null ? !routine : mirror
  if (show) {
    const stamp = c(`${new Date().toISOString().slice(11, 19)}Z`, 'grey')
    const who = name ? c(name.padEnd(12), 'cyan') : c('watchdog'.padEnd(12), 'dim')
    console.log(`  ${c('[', 'grey')}${stamp}${c(']', 'grey')} ${who} ${c(message, ...levelStyle(level))}`)
  }
}

export function getLog() {
  return log.slice().reverse()
}

const CYCLE_CONCURRENCY = 4

/** Run `fn` over `items` with at most `limit` in flight. */
async function runLimited(items, limit, fn) {
  const queue = [...items]
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift())
  })
  await Promise.all(workers)
}

function blankStats() {
  return {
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
    nextAt: null,
  }
}

function makeRuntime(target, intervalSeconds) {
  const interval = clampInterval(target.intervalSeconds || intervalSeconds)
  return {
    key: target.machineId || crypto.randomUUID(),
    name: target.name,
    target,
    interval,
    machine: null,
    machineAgeMs: null,
    running: false,
    // null = due on the first scheduler tick, so a restart checks immediately.
    stats: { ...blankStats(), nextAt: null },
  }
}

/**
 * Read settings.js when it changed, then make the runtime table match it.
 * Stats, last machine and counters survive for keys that still exist, so editing
 * one entry does not wipe the history of the others.
 */
export async function syncTargets({ force = false, quiet = false } = {}) {
  const info = settingsFileInfo()
  if (force || !settingsCache || info.mtimeMs !== settingsMtime) {
    settingsCache = await loadSettings()
    settingsMtime = info.mtimeMs
  }

  const cfg = getConfig()
  const source = settingsCache.servers.length ? 'settings.js' : 'store'
  const interval = settingsCache.servers.length ? settingsCache.intervalSeconds : cfg.intervalSeconds

  const wanted = settingsCache.servers.length
    ? settingsCache.servers
    : (cfg.machineId || cfg.apiKey || cfg.publicUrl)
      ? [{
          name: 'sandbox',
          machineId: cfg.machineId,
          apiKey: cfg.apiKey,
          publicUrl: cfg.publicUrl,
          intervalSeconds: null,
        }]
      : []

  const keys = new Set()
  for (const target of wanted) {
    const runtime = makeRuntime(target, interval)
    keys.add(runtime.key)
    const existing = runtimes.get(runtime.key)
    if (existing) {
      existing.name = runtime.name
      existing.target = runtime.target
      existing.interval = runtime.interval
      runtimes.set(runtime.key, existing)
    } else {
      runtimes.set(runtime.key, runtime)
      // At boot the banner already lists the boxes, so this would print twice.
      if (!quiet) push('info', runtime.name, `watching ${target.machineId || '(no machine set)'}`)
    }
  }
  for (const key of [...runtimes.keys()]) {
    if (!keys.has(key)) {
      const gone = runtimes.get(key)
      runtimes.delete(key)
      push('info', gone?.name, 'removed from settings')
    }
  }

  return { source, interval, errors: settingsCache.errors || [] }
}

export function meta() {
  return {
    source: settingsCache?.servers?.length ? 'settings.js' : 'store',
    settingsFile: settingsFileInfo(),
    settingsErrors: settingsCache?.errors || [],
    intervalSeconds: settingsCache?.servers?.length
      ? settingsCache.intervalSeconds
      : getConfig().intervalSeconds,
    count: runtimes.size,
  }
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
 * Pure decision function — no network, so every branch can be tested directly.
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

function markAction(rt, kind, detail, ok = true) {
  rt.stats.lastAction = { kind, at: Date.now(), detail, ok }
}

async function httpPing(rt, url) {
  const started = Date.now()
  rt.stats.pings += 1
  rt.stats.lastAt = started
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'keep-it-alive/1.2' },
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    })
    const body = (await res.text()).slice(0, 160)
    const ms = Date.now() - started
    rt.stats.lastStatus = res.status
    rt.stats.lastLatencyMs = ms
    rt.stats.lastError = null
    if (res.ok) {
      rt.stats.ok += 1
      rt.stats.lastOkAt = started
      rt.stats.consecutiveFails = 0
      // Every 6th success (~30 min at a 5-minute interval) prints, as a heartbeat.
      push('ok', rt.name, `health 200 in ${ms} ms${body ? ` — ${body}` : ''}`, {
        mirror: rt.stats.pings % 6 === 0,
      })
      return { ok: true, status: res.status, ms }
    }
    rt.stats.fail += 1
    rt.stats.consecutiveFails += 1
    push('warn', rt.name, `health HTTP ${res.status} in ${ms} ms — bot may be down inside a live machine`)
    return { ok: false, status: res.status, ms }
  } catch (err) {
    const ms = Date.now() - started
    rt.stats.fail += 1
    rt.stats.consecutiveFails += 1
    rt.stats.lastLatencyMs = ms
    rt.stats.lastError = err?.name === 'TimeoutError' ? 'timeout after 20s' : String(err?.message || err)
    push('err', rt.name, `health ping failed: ${rt.stats.lastError}`)
    return { ok: false, error: rt.stats.lastError }
  }
}

/** One full cycle for one box: read, decide, act. */
export async function cycle(rt, { quiet = false } = {}) {
  if (!rt || rt.running) return { action: 'skip', reason: 'already running' }
  rt.running = true
  rt.stats.cycles += 1
  const { apiKey, machineId, publicUrl } = rt.target

  try {
    // With no key or machine the only honest thing left is the plain health check.
    if (!apiKey || !machineId) {
      const url = healthUrl(publicUrl)
      if (!url) {
        if (!quiet) push('warn', rt.name, 'Add an API key and machine id — nothing to watch yet.')
        return { action: 'skip', reason: 'not configured' }
      }
      const result = await httpPing(rt, url)
      markAction(rt, 'ping', result.ok ? `200 in ${result.ms} ms` : result.error || `HTTP ${result.status}`, result.ok)
      return { action: 'ping', result }
    }

    let machine = null
    let readError = null
    try {
      machine = summarizeMachine(await getMachine(apiKey, machineId))
    } catch (err) {
      readError = err
    }

    if (readError) {
      const detail = readError.status
        ? `HTTP ${readError.status} ${readError.code || ''}`.trim()
        : readError.message
      if (readError.status === 409 && readError.code === 'machine_cooldown') {
        rt.stats.cooldownSkips += 1
        push('warn', rt.name, `cooldown active — retry in ${readError.retryAfterSeconds ?? '?'}s`)
        markAction(rt, 'cooldown', detail, false)
        return { action: 'cooldown', secondsLeft: readError.retryAfterSeconds }
      }
      push('err', rt.name, `machine read failed: ${detail}`)
      markAction(rt, 'error', detail, false)
      return { action: 'error', error: detail }
    }

    const prev = rt.machine
    rt.machine = machine
    rt.machineAgeMs = 0

    if (prev && prev.state !== machine.state) push('info', rt.name, `state ${prev.state} -> ${machine.state}`)
    if (prev && prev.runStartedAt !== machine.runStartedAt) push('info', rt.name, `new run window ${machine.runStartedAt}`)

    const decision = decide(machine)

    if (decision.action === 'ping') {
      const url = healthUrl(publicUrl || rt.target.publicUrl)
      if (!url) {
        if (!quiet) push('warn', rt.name, 'Running, but no public URL set — cannot verify the bot answers.')
        markAction(rt, 'ping', 'no url', false)
        return { action: 'ping', result: null }
      }
      const result = await httpPing(rt, url)
      markAction(rt, 'ping', result.ok ? `200 in ${result.ms} ms` : result.error || `HTTP ${result.status}`, result.ok)
      return { action: 'ping', result }
    }

    if (decision.action === 'cooldown') {
      rt.stats.cooldownSkips += 1
      const mins = Math.ceil((decision.secondsLeft || 0) / 60)
      push('warn', rt.name, `${decision.reason} — ~${mins} min left, not retrying`)
      markAction(rt, 'cooldown', `${mins} min left`, true)
      return decision
    }

    if (decision.action === 'wait') {
      push('info', rt.name, `${decision.reason} — allowing it to finish`)
      markAction(rt, 'wait', decision.reason, true)
      return decision
    }

    if (decision.action === 'wake') {
      try {
        const m = await wakeMachine(apiKey, machineId)
        rt.stats.wakes += 1
        rt.machine = summarizeMachine(m) || rt.machine
        push('info', rt.name, `wake sent — ${decision.reason}`)
        markAction(rt, 'wake', 'machine resumed', true)
      } catch (err) {
        const detail = `${err.status || ''} ${err.code || err.message}`.trim()
        push('err', rt.name, `wake failed: ${detail}`)
        markAction(rt, 'wake', detail, false)
      }
      return decision
    }

    if (decision.action === 'resume' || decision.action === 'start') {
      try {
        const op = decision.action === 'resume'
          ? await resumeMachine(apiKey, machineId)
          : await startMachine(apiKey, machineId)
        if (decision.action === 'resume') rt.stats.resumes += 1
        else rt.stats.starts += 1
        push('info', rt.name, `${decision.action} accepted (operation ${op?.id || '?'}) — following it`)
        const settled = op?.id ? await waitForOperation(apiKey, op.id, { timeoutMs: 75000 }) : null
        if (settled?.ok) {
          push('ok', rt.name, `${decision.action} succeeded`)
          markAction(rt, decision.action, 'succeeded', true)
        } else if (settled?.timedOut) {
          push('warn', rt.name, `${decision.action} still running server-side — it will appear in the next state read`)
          markAction(rt, decision.action, 'still running', true)
        } else {
          const e = settled?.error?.code || settled?.operation?.state || 'unknown'
          push('err', rt.name, `${decision.action} failed: ${e}`)
          markAction(rt, decision.action, `failed: ${e}`, false)
        }
      } catch (err) {
        const detail = `${err.status || ''} ${err.code || err.message}`.trim()
        push('err', rt.name, `${decision.action} failed: ${detail}`)
        markAction(rt, decision.action, detail, false)
      }
      return decision
    }

    if (!quiet) push('info', rt.name, `nothing to do — ${decision.reason}`)
    markAction(rt, 'skip', decision.reason, true)
    return decision
  } finally {
    rt.running = false
    // Add up to 10% jitter. With 100 boxes on the same interval this spreads the
    // burst instead of firing all of them in the same second, every cycle.
    const jitter = Math.round(Math.random() * rt.interval * 100)
    rt.stats.nextAt = Date.now() + rt.interval * 1000 + jitter
  }
}

export async function cycleAll(options) {
  const results = []
  await runLimited([...runtimes.values()], CYCLE_CONCURRENCY, async (rt) => {
    results.push({ key: rt.key, name: rt.name, ...(await cycle(rt, options)) })
  })
  return results
}

export async function pingNow(key) {
  await syncTargets()
  if (key) {
    const rt = runtimes.get(key)
    if (!rt) return { action: 'skip', reason: 'unknown box' }
    rt.stats.nextAt = null
    const result = await cycle(rt, { quiet: true })
    return { key, name: rt.name, ...result }
  }
  const results = []
  const all = [...runtimes.values()]
  for (const rt of all) rt.stats.nextAt = null
  await runLimited(all, CYCLE_CONCURRENCY + 2, async (rt) => {
    results.push({ key: rt.key, name: rt.name, ...(await cycle(rt, { quiet: true })) })
  })
  return results
}

/** Read-only refresh used by the dashboard poll. Never wakes anything. */
export async function refreshNow() {
  await syncTargets()
  await Promise.all([...runtimes.values()].map(async (rt) => {
    const { apiKey, machineId } = rt.target
    if (!apiKey || !machineId) return
    try {
      rt.machine = summarizeMachine(await getMachine(apiKey, machineId))
      rt.machineAgeMs = 0
    } catch {
      /* keep the last known state; the cycle will report the error */
    }
  }))
}

function publicRuntime(rt) {
  return {
    key: rt.key,
    name: rt.name,
    machineId: rt.target.machineId || '',
    publicUrl: rt.target.publicUrl || '',
    hasKey: Boolean(rt.target.apiKey),
    intervalSeconds: rt.interval,
    machine: rt.machine,
    machineAgeMs: rt.machineAgeMs,
    running: rt.running,
    stats: { ...rt.stats },
  }
}

export function snapshot() {
  return {
    ...meta(),
    now: Date.now(),
    servers: [...runtimes.values()].map(publicRuntime),
    log: getLog(),
  }
}

/** Look up one box's credentials for a server-side action (never sent to a browser). */
export function runtimeTarget(key) {
  const rt = runtimes.get(key)
  if (!rt) return null
  return { name: rt.name, machineId: rt.target.machineId, apiKey: rt.target.apiKey }
}

export function getMachineCache() {
  const first = [...runtimes.values()][0]
  return first ? first.machine : null
}

export async function startScheduler() {
  stopScheduler()
  await syncTargets()
  const tick = async () => {
    try {
      await syncTargets()
      const due = [...runtimes.values()].filter((rt) => !rt.running && (!rt.stats.nextAt || rt.stats.nextAt <= Date.now()))
      if (!due.length) return
      await runLimited(due, CYCLE_CONCURRENCY, (rt) =>
        cycle(rt).catch((err) => push('err', rt.name, `cycle crashed: ${err.message}`))
      )
    } catch (err) {
      push('err', null, `scheduler tick failed: ${err.message}`)
    }
  }
  // One due-check every 10 s. Network calls only happen for boxes that are due,
  // so a 1 GB box stays idle between intervals.
  timer = setInterval(tick, 10000)
  timer.unref?.()
  const metaNow = meta()
  push('info', null, `scheduler started — ${metaNow.count} box(es) from ${metaNow.source}`)
  await tick()
}

export function stopScheduler() {
  if (timer) clearInterval(timer)
  timer = null
}

/** Re-read settings.js now, and adopt any interval change without a restart. */
export async function reloadSettings() {
  const before = meta()
  await syncTargets({ force: true })
  const after = meta()
  push('info', null, `settings reloaded — ${before.count} -> ${after.count} box(es)`)
  if (!timer) await startScheduler()
  return after
}

export async function restartSchedulerWithNewInterval(seconds) {
  saveConfig({ intervalSeconds: clampInterval(seconds) })
  const cfg = getConfig()
  for (const rt of runtimes.values()) {
    if (!rt.target.intervalSeconds) rt.interval = cfg.intervalSeconds
    rt.stats.nextAt = Date.now() + rt.interval * 1000
  }
  if (!timer) await startScheduler()
  return cfg
}

/** Lease helper kept for callers that want it; not used by the scheduler. */
export function leaseId() {
  return crypto.createHash('sha1').update('keep-it-alive').digest('hex').slice(0, 12)
}
