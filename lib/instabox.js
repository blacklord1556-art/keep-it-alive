// InstaBox API client. Every endpoint here is taken from the published OpenAPI
// document (https://api.instabox.sh/v1/openapi.json) and the lifecycle docs, and
// verified against a live account:
//
//   GET  /v1/machines/{id}                 -> machine object (never wakes it)
//   POST /v1/machines/{id}/wake            -> 200 + machine   (body {} only)
//   POST /v1/machines/{id}/resume          -> 202 + operation (Idempotency-Key required)
//   POST /v1/machines/{id}/start           -> 202 + operation (Idempotency-Key required)
//   GET  /v1/operations/{id}?wait=25s      -> operation, long-polled
//   POST /v1/machines/{id}/exec            -> { stdout, stderr, exitCode }
//
// Lifecycle calls answer 202 with an operation, so this module offers to follow it.
import crypto from 'node:crypto'

const BASE = process.env.INSTABOX_BASE || 'https://api.instabox.sh'

function apiError(status, payload) {
  const e = payload?.error || {}
  const err = new Error(e.message || `HTTP ${status}`)
  err.status = status
  err.code = e.code || null
  err.retryable = Boolean(e.retryable)
  err.retryAfterSeconds = e.retryAfterSeconds ?? payload?.retryAfterSeconds ?? null
  return err
}

async function request(pathname, { method = 'GET', key, body, headers = {}, timeout = 25000 } = {}) {
  if (!key) throw Object.assign(new Error('No API key configured'), { status: 0, code: 'no_key' })
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      'X-API-Key': key,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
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

/** Read-only. Safe to call in a loop: it never wakes the machine. */
export async function getMachine(key, id) {
  if (!id) throw Object.assign(new Error('No machine id configured'), { status: 0, code: 'no_machine' })
  return request(`/v1/machines/${encodeURIComponent(id)}`, { key })
}

export async function listMachines(key) {
  const data = await request('/v1/machines', { key })
  return Array.isArray(data?.machines) ? data.machines : []
}

/**
 * Wake a machine that paused itself. Returns the machine (200), not an operation,
 * so there is nothing to follow. On a machine that is already running this is a
 * harmless no-op that returns the current machine object.
 */
export async function wakeMachine(key, id) {
  return request(`/v1/machines/${encodeURIComponent(id)}/wake`, { method: 'POST', key, body: {} })
}

/** Resume a paused machine. Returns an operation (202). */
export async function resumeMachine(key, id) {
  return request(`/v1/machines/${encodeURIComponent(id)}/resume`, {
    method: 'POST',
    key,
    body: {},
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  })
}

/** Start a stopped (or paused) machine. Returns an operation (202). */
export async function startMachine(key, id) {
  return request(`/v1/machines/${encodeURIComponent(id)}/start`, {
    method: 'POST',
    key,
    body: {},
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  })
}

/** Follow an operation. `wait` long-polls server-side, capped at 30s. */
export async function getOperation(key, operationId, { wait = '20s' } = {}) {
  const q = wait ? `?wait=${encodeURIComponent(wait)}` : ''
  return request(`/v1/operations/${encodeURIComponent(operationId)}${q}`, { key, timeout: 35000 })
}

/**
 * Wait for an operation to reach a terminal state.
 * Returns { ok, operation, timedOut }.
 */
export async function waitForOperation(key, operationId, { timeoutMs = 90000 } = {}) {
  const deadline = Date.now() + timeoutMs
  const MIN_GAP_MS = 1500
  let op = null
  while (Date.now() < deadline) {
    const askedAt = Date.now()
    try {
      op = await getOperation(key, operationId, { wait: '20s' })
    } catch (err) {
      if (err.status === 404) throw err
      return { ok: false, operation: op, timedOut: false, error: err }
    }
    if (!op || op.state === 'succeeded' || op.state === 'failed') break
    // The long poll normally blocks server-side for up to 20 s. If it answers
    // immediately (proxy stripped `wait`, or the op is still queued) do not spin:
    // this keeps the loop bounded on a 1 GB box instead of hammering the API.
    const spent = Date.now() - askedAt
    if (spent < MIN_GAP_MS) await new Promise((r) => setTimeout(r, MIN_GAP_MS - spent))
  }
  const settled = op && (op.state === 'succeeded' || op.state === 'failed')
  return {
    ok: Boolean(op && op.state === 'succeeded'),
    operation: op,
    timedOut: !settled,
    error: op?.error || null,
  }
}

export async function execOnMachine(key, id, cmd, timeout = 45000) {
  return request(`/v1/machines/${encodeURIComponent(id)}/exec`, {
    method: 'POST',
    key,
    body: { cmd },
    timeout,
  })
}

/**
 * Hold an activity lease. Documented as keeping a machine from an idle pause,
 * but it does NOT count as "use" for the free plan's run extension — which is
 * why the pinger prefers real port traffic. Exposed for completeness.
 */
export async function holdLease(key, id, leaseId, ttlSeconds = 300) {
  const ttl = Math.min(Math.max(Number(ttlSeconds) || 300, 30), 3600)
  return request(`/v1/machines/${encodeURIComponent(id)}/activity-leases/${encodeURIComponent(leaseId)}`, {
    method: 'PUT',
    key,
    body: { ttlSeconds: ttl },
  })
}

export async function releaseLease(key, id, leaseId) {
  return request(`/v1/machines/${encodeURIComponent(id)}/activity-leases/${encodeURIComponent(leaseId)}`, {
    method: 'DELETE',
    key,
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
    autoSuspendedAt: m.autoSuspendedAt || null,
    autoSuspendAfterSeconds: m.autoSuspendAfterSeconds ?? null,
    maxRunMinutes: m.maxRunMinutes ?? null,
    oomKills: m.oomKills ?? null,
    free: m.free ?? null,
  }
}
