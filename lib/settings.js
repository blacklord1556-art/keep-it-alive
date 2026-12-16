// lib/settings.js — loads settings.js (multi-box config) or reports it missing.
//
// NOTE: this file was missing from the repo — .gitignore has a bare
// `settings.js` pattern, which also matches lib/settings.js, so it was
// never committed. Recreated from the contract in lib/pinger.js + server.js:
//   loadSettings()    -> { servers, intervalSeconds, errors }
//   settingsFileInfo() -> { file, exists, mtimeMs }
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_INTERVAL = 300

function clampInterval(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL
  return Math.min(Math.max(Math.round(n), 60), 1500)
}

export function settingsFileInfo() {
  const file = path.resolve(process.env.SETTINGS_FILE || './settings.js')
  try {
    const st = fs.statSync(file)
    return { file, exists: true, mtimeMs: st.mtimeMs }
  } catch (_e) {
    return { file, exists: false, mtimeMs: -1 }
  }
}

function classify(token, entry) {
  if (/^m_[A-Za-z0-9]+$/.test(token)) entry.machineId = token
  else if (/^ibk_/.test(token)) entry.apiKey = token
  else if (/^https?:\/\//.test(token)) entry.publicUrl = token
  else entry.name = entry.name ? entry.name + ' ' + token : token
}

function parseTable(text, servers, errors, seen) {
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const entry = { name: '', machineId: '', apiKey: '', publicUrl: '', intervalSeconds: null }
    for (const token of line.split(/\s+/)) classify(token, entry)
    if (!entry.machineId) {
      errors.push('settings.js table line has no machine id (m_...): ' + line.slice(0, 80))
      continue
    }
    if (seen.has(entry.machineId)) {
      errors.push('duplicate machine id in settings.js: ' + entry.machineId)
      continue
    }
    seen.add(entry.machineId)
    entry.name = entry.name || entry.machineId
    servers.push(entry)
  }
}

export async function loadSettings() {
  const info = settingsFileInfo()
  if (!info.exists) return { servers: [], intervalSeconds: DEFAULT_INTERVAL, errors: [] }
  let mod
  try {
    mod = await import(pathToFileURL(info.file).href + '?t=' + Math.floor(info.mtimeMs))
  } catch (e) {
    return { servers: [], intervalSeconds: DEFAULT_INTERVAL, errors: ['could not load settings.js: ' + e.message] }
  }
  const raw = mod.default || {}
  const errors = []
  const servers = []
  const seen = new Set()
  const intervalSeconds = clampInterval(raw.intervalSeconds ?? DEFAULT_INTERVAL)
  if (typeof raw.table === 'string') parseTable(raw.table, servers, errors, seen)
  if (Array.isArray(raw.servers)) {
    for (const s of raw.servers) {
      if (!s || typeof s !== 'object') continue
      if (s.enabled === false) continue
      const entry = {
        name: String(s.name || s.machineId || ''),
        machineId: String(s.machineId || '').trim(),
        apiKey: String(s.apiKey || '').trim(),
        publicUrl: String(s.publicUrl || '').trim(),
        intervalSeconds: s.intervalSeconds != null ? clampInterval(s.intervalSeconds) : null,
      }
      if (!entry.machineId) {
        errors.push('settings.js server entry has no machineId: ' + (entry.name || '(unnamed)'))
        continue
      }
      if (seen.has(entry.machineId)) {
        errors.push('duplicate machine id in settings.js: ' + entry.machineId)
        continue
      }
      seen.add(entry.machineId)
      entry.name = entry.name || entry.machineId
      servers.push(entry)
    }
  }
  return { servers, intervalSeconds, errors }
}
