// scripts/check-once.mjs
//
// One-shot keep-alive check, made for GitHub Actions (or any cron runner).
//
// It runs a single cycle for each box below — the same decision the
// long-running server makes in lib/pinger.js (`decide`), kept in sync here:
//   running  -> ping the box's /health. That traffic counts as *use* on the
//               free plan, which is what grows the run from 120 to 480 min.
//   paused   -> wake when the machine paused itself (autoSuspendedAt set),
//               otherwise resume. Then follow the operation.
//   stopped  -> start, then follow the operation.
//   cooldown / starting / resuming / ... -> do nothing, log when it ends.
//   no key   -> ping-only: ping /health, cannot wake.
//
// Config comes from the environment, never from a file in this repo:
//   INSTABOX_API_KEY_1.._5  InstaBox keys, one per account:
//     _1 varnox-host, _2 account 2, _3 varnox-worker-3, _4 varnox-worker-4, _5 varnox-worker-5
// Set it as a GitHub Actions secret (repo Settings -> Secrets and variables
// -> Actions). A box whose key is missing runs ping-only until its secret
// is set.
//
// Exit code: 0 when every box was checked, even if one is down or cooling
// down — those are normal states, not failures. 1 when a box errored (bad
// key, health ping failed, wake/start failed) so the run shows as failed
// and the log says what happened, and 1 when the run itself cannot work
// (no boxes configured at all).

import {
  getMachine,
  resumeMachine,
  startMachine,
  summarizeMachine,
  wakeMachine,
  waitForOperation,
} from '../lib/instabox.js'

const BOXES = [
  {
    name: 'varnox-host',
    machineId: 'm_agrhxbjsoerweubom5ul5tk73m',
    apiKey: process.env.INSTABOX_API_KEY_1 || '',
    publicUrl: 'https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/health',
  },
  {
    name: 'varnox-worker-3',
    machineId: 'm_agriwfi734zate2s4sxh4xwpvq',
    apiKey: process.env.INSTABOX_API_KEY_3 || '',
    publicUrl: 'https://4000-agriwfi734zate2s4sxh4xwpvq.instabox.tech/health',
  },
  {
    name: 'varnox-worker-4',
    machineId: 'm_agriwmdwquywpqggkx6odbscae',
    apiKey: process.env.INSTABOX_API_KEY_4 || '',
    publicUrl: 'https://4000-agriwmdwquywpqggkx6odbscae.instabox.tech/health',
  },
  {
    name: 'varnox-worker-5',
    machineId: 'm_agriwopopnqqhrywl3d6lh2bym',
    apiKey: process.env.INSTABOX_API_KEY_5 || '',
    publicUrl: 'https://4000-agriwopopnqqhrywl3d6lh2bym.instabox.tech/health',
  },
]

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

async function pingHealth(url) {
  const started = Date.now()
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'keep-it-alive/1.2' },
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    })
    await res.text()
    return { ok: res.ok, status: res.status, ms: Date.now() - started }
  } catch (err) {
    return {
      ok: false,
      error: err?.name === 'TimeoutError' ? 'timeout after 20s' : String(err?.message || err),
      ms: Date.now() - started,
    }
  }
}

// Mirrors lib/pinger.js `decide()`. Returns { action, reason, secondsLeft? }.
function decide(machine, now = Date.now()) {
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

async function checkBox(box) {
  const log = (msg) => console.log(`[${box.name}] ${msg}`)

  // No key: the only honest thing left is the plain health check.
  if (!box.apiKey) {
    const url = healthUrl(box.publicUrl)
    if (!url) {
      log('no API key and no public URL — nothing to check')
      return 'skip'
    }
    const r = await pingHealth(url)
    log(r.ok ? `ping-only: health ${r.status} in ${r.ms} ms` : `ping-only: health failed: ${r.error || `HTTP ${r.status}`}`)
    return r.ok ? 'ping' : 'error'
  }

  let machine
  try {
    machine = summarizeMachine(await getMachine(box.apiKey, box.machineId))
  } catch (err) {
    const detail = err.status ? `HTTP ${err.status} ${err.code || ''}`.trim() : String(err.message || err)
    log(`machine read failed: ${detail}`)
    return 'error'
  }

  const d = decide(machine)
  log(`state=${machine.state} -> ${d.action} (${d.reason})`)

  if (d.action === 'ping') {
    const url = healthUrl(box.publicUrl)
    if (!url) {
      log('running, but no public URL set — cannot verify the bot answers')
      return 'ping'
    }
    const r = await pingHealth(url)
    log(r.ok ? `health ${r.status} in ${r.ms} ms` : `health failed: ${r.error || `HTTP ${r.status}`}`)
    return r.ok ? 'ping' : 'error'
  }

  if (d.action === 'cooldown' || d.action === 'wait' || d.action === 'skip') return d.action

  if (d.action === 'wake') {
    try {
      await wakeMachine(box.apiKey, box.machineId)
      log('wake sent')
      return 'wake'
    } catch (err) {
      log(`wake failed: ${err.status || ''} ${err.code || err.message}`.trim())
      return 'error'
    }
  }

  // resume or start: the call answers 202 with an operation, so follow it.
  try {
    const op = d.action === 'resume'
      ? await resumeMachine(box.apiKey, box.machineId)
      : await startMachine(box.apiKey, box.machineId)
    log(`${d.action} accepted (operation ${op?.id || '?'}) — following it`)
    if (!op?.id) return d.action
    const settled = await waitForOperation(box.apiKey, op.id, { timeoutMs: 75000 })
    if (settled?.ok) {
      log(`${d.action} succeeded`)
    } else if (settled?.timedOut) {
      log(`${d.action} still running server-side — the next run will see the new state`)
    } else {
      log(`${d.action} failed: ${settled?.error?.code || settled?.operation?.state || 'unknown'}`)
      return 'error'
    }
    return d.action
  } catch (err) {
    log(`${d.action} failed: ${err.status || ''} ${err.code || err.message}`.trim())
    return 'error'
  }
}

const results = []
for (const box of BOXES) {
  try {
    results.push(await checkBox(box))
  } catch (err) {
    console.error(`[${box.name}] crashed: ${err?.message || err}`)
    results.push('error')
  }
}

const configured = BOXES.filter((b) => b.apiKey || b.publicUrl).length
if (!configured) {
  console.error('no boxes configured: set INSTABOX_API_KEY_1 as an Actions secret')
  process.exit(1)
}
if (results.includes('error')) {
  console.error('one or more boxes errored (see above) — exiting 1 so the run shows as failed')
  process.exit(1)
}
console.log(`done: ${results.join(', ')}`)
