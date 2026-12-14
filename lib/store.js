// Config storage. The API key lives only on this machine, in a 0600 file.
// It is never sent to the browser — the UI only ever sees a masked form.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data')
const CONFIG_FILE = path.join(DATA_DIR, 'config.json')
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt')

const DEFAULTS = {
  publicUrl: '',
  apiKey: '',
  machineId: '',
  intervalSeconds: 300,
}

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
}

function writePrivate(file, text) {
  ensureDir()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
}

export function getConfig() {
  ensureDir()
  if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULTS }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return { ...DEFAULTS, ...raw }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveConfig(patch) {
  const next = { ...getConfig(), ...patch }
  next.intervalSeconds = clampInterval(next.intervalSeconds)
  writePrivate(CONFIG_FILE, JSON.stringify(next, null, 2))
  return next
}

export function clampInterval(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return DEFAULTS.intervalSeconds
  // Anything above 25 minutes can let a 30-minute idle timer fire in the gap.
  return Math.min(Math.max(Math.round(n), 60), 1500)
}

export function maskKey(key) {
  if (!key) return ''
  if (key.length <= 12) return '••••'
  return `${key.slice(0, 8)}…${key.slice(-4)}`
}

/** Config safe to send to a browser. */
export function publicConfig(cfg = getConfig()) {
  return {
    publicUrl: cfg.publicUrl,
    machineId: cfg.machineId,
    intervalSeconds: cfg.intervalSeconds,
    hasKey: Boolean(cfg.apiKey),
    keyMasked: maskKey(cfg.apiKey),
  }
}

/**
 * Access token for the dashboard.
 *
 * DASHBOARD_TOKEN is checked first on purpose: the stock Pterodactyl Node.js egg
 * defines its own ACCESS_TOKEN variable for Git credentials, and reusing that name
 * would silently turn a GitHub PAT into this dashboard's password.
 */
export function tokenEnvName() {
  if (process.env.DASHBOARD_TOKEN) return 'DASHBOARD_TOKEN'
  if (process.env.ACCESS_TOKEN) return 'ACCESS_TOKEN'
  return null
}

/**
 * Comes from DASHBOARD_TOKEN (or ACCESS_TOKEN), or is generated once and stored
 * 0600 next to the config. Printed to the console on first run.
 */
export function accessToken({ create = false } = {}) {
  if (process.env.DASHBOARD_TOKEN) return process.env.DASHBOARD_TOKEN
  if (process.env.ACCESS_TOKEN) return process.env.ACCESS_TOKEN
  if (fs.existsSync(TOKEN_FILE)) {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
    if (t) return t
  }
  if (!create) return null
  const t = crypto.randomBytes(24).toString('hex')
  writePrivate(TOKEN_FILE, `${t}\n`)
  return t
}

export function tokenMatches(supplied) {
  const expected = accessToken()
  if (!expected || typeof supplied !== 'string' || !supplied) return false
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}
