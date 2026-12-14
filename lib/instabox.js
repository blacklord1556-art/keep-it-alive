// Minimal client for the endpoints this tool actually uses.
// Verified against a live InstaBox account:
//   GET  /v1/machines              -> { machines: [...], nextCursor }
//   GET  /v1/machines/{id}         -> machine object
//   POST /v1/machines/{id}/exec    -> { stdout, stderr, exitCode, ... }   body: { cmd }
// No start/wake call is needed: a request to the machine's public port resumes it.
const BASE = process.env.INSTABOX_BASE || 'https://api.instabox.sh'

function apiError(status, payload) {
  const message =
    payload?.error?.message || payload?.message || `HTTP ${status}`
  const err = new Error(message)
  err.status = status
  err.code = payload?.error?.code || null
  err.retryAfterSeconds = payload?.error?.retryAfterSeconds ?? payload?.retryAfterSeconds ?? null
  return err
}

async function request(pathname, { method = 'GET', key, body, timeout = 20000 } = {}) {
  if (!key) throw Object.assign(new Error('No API key configured'), { status: 0, code: 'no_key' })
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      'X-API-Key': key,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { message: text.slice(0, 300) }
  }
  if (!res.ok) throw apiError(res.status, payload)
  return payload
}

export async function listMachines(key) {
  const data = await request('/v1/machines', { key })
  return Array.isArray(data?.machines) ? data.machines : []
}

export async function getMachine(key, id) {
  if (!id) throw Object.assign(new Error('No machine id configured'), { status: 0, code: 'no_machine' })
  return request(`/v1/machines/${encodeURIComponent(id)}`, { key })
}

export async function execOnMachine(key, id, cmd, timeout = 45000) {
  if (!id) throw Object.assign(new Error('No machine id configured'), { status: 0, code: 'no_machine' })
  return request(`/v1/machines/${encodeURIComponent(id)}/exec`, {
    method: 'POST',
    key,
    body: { cmd },
    timeout,
  })
}

/** Condense a machine object into the fields the dashboard shows. */
export function summarizeMachine(m) {
  if (!m) return null
  return {
    id: m.id,
    name: m.name,
    state: m.state,
    desiredState: m.desiredState,
    ready: Boolean(m.runtime?.ready),
    runStartedAt: m.runStartedAt || null,
    cooldownUntil: m.cooldownUntil || null,
    autoSuspendAfterSeconds: m.autoSuspendAfterSeconds ?? null,
    maxRunMinutes: m.maxRunMinutes ?? null,
    oomKills: m.oomKills ?? null,
    free: m.free ?? null,
  }
}
