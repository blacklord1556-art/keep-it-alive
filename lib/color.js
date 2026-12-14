// Console colour.
//
// Colours are written to stdout only — the dashboard's JSON log is always plain
// text, so escape codes can never leak into the browser.
//
// Auto-detection is awkward here: a Pterodactyl container's stdout is a pipe, not
// a TTY, yet the panel console *does* render ANSI. So auto means "TTY or panel
// mode". Override with:
//
//   COLOR=always   force on  (piping to a file, docker logs)
//   COLOR=never    force off
//   NO_COLOR=1     force off, the usual convention
const CODES = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
  grey: '\u001b[90m',
}

let enabled = false

/** Decide once, at startup, before the scheduler starts printing. */
export function configureColor({ panel = false } = {}) {
  const mode = String(process.env.COLOR || '').toLowerCase()
  const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''

  if (noColor) enabled = false
  else if (mode === 'always' || mode === 'force' || mode === '1') enabled = true
  else if (mode === 'never' || mode === 'off' || mode === '0') enabled = false
  else enabled = Boolean(process.stdout.isTTY) || panel

  return enabled
}

export function colorOn() {
  return enabled
}

/** c('text', 'green', 'bold') -> coloured text, or the text unchanged when off. */
export function c(text, ...styles) {
  if (!enabled) return String(text)
  const prefix = styles.map((s) => CODES[s] || '').join('')
  return `${prefix}${text}${CODES.reset}`
}

/** Style a log line by its level. */
export function levelStyle(level) {
  switch (level) {
    case 'ok': return ['green']
    case 'warn': return ['yellow']
    case 'err': return ['red']
    default: return ['grey']
  }
}

/** Style a machine state word the same way the dashboard does. */
export function stateStyle(state) {
  switch (state) {
    case 'running': return ['green', 'bold']
    case 'paused':
    case 'suspended':
    case 'resuming':
    case 'starting': return ['yellow']
    case 'stopped':
    case 'error': return ['red']
    default: return ['grey']
  }
}
