'use strict'

// The delegate log (R16): <dataDir>/delegates/log.jsonl, one JSON entry per line,
// written under a lock across sessions; delegate-prune.js prunes it after 30 days of session inactivity, once the
// outcomes are archived in spend/<id>.outcomes.jsonl. Text values longer than MAX_TEXT are trimmed.
// Family: delegate.

const fs = require('node:fs')
const path = require('node:path')
const run = require('./run.js')
const { withLock } = require('./common.js')

const LOCK_OPTIONS = { waitMs: 10000, staleMs: 60000 }

const MAX_TEXT = 4000

function logFile(dataDir) {
  return path.join(dataDir, 'delegates', 'log.jsonl')
}

function sanitizeValue(value) {
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) {
      return value.slice(0, MAX_TEXT) + '…'
    }
    return value
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue)
  }
  const result = {}
  for (const [k, v] of Object.entries(value)) {
    result[k] = sanitizeValue(v)
  }
  return result
}

// Appends one entry as a line. Creates folder. Returns false on failure, never throws.
function appendEntry(dataDir, entry) {
  try {
    const file = logFile(dataDir)
    const sanitized = sanitizeValue(entry)
    withLock(path.join(dataDir, 'delegates', '.log'), () => {
      fs.appendFileSync(file, JSON.stringify(sanitized) + '\n')
    }, LOCK_OPTIONS)
    return true
  } catch {
    return false
  }
}

// Appends one entry like appendEntry, except that a `result` or an `ended` line of an attempt (session, task, attempt)
// the log already holds with that kind is not written: the check and the write share one lock, so two closings of one
// attempt leave one line (R15). Returns whether it wrote; a line that cannot be written gives false, never an error.
const ONCE_KINDS = new Set(['result', 'ended'])

function appendOnce(dataDir, entry) {
  if (!ONCE_KINDS.has(entry.kind)) return appendEntry(dataDir, entry)
  try {
    const sanitized = sanitizeValue(entry)
    const key = attemptKey(sanitized.session ?? null, sanitized.task, sanitized.attempt)
    let wrote = false
    withLock(path.join(dataDir, 'delegates', '.log'), () => {
      const held = readFileEntries(dataDir, { task: null, session: null, since: 0 }).some((e) => e.kind === sanitized.kind
        && typeof e.task === 'string' && attemptKey(e.session ?? null, e.task, e.attempt) === key)
      if (held) return
      fs.appendFileSync(logFile(dataDir), JSON.stringify(sanitized) + '\n')
      wrote = true
    }, LOCK_OPTIONS)
    return wrote
  } catch {
    return false
  }
}

// The key that names one attempt of one session's task in the log.
const attemptKey = (session, task, attempt) => `${session ?? ''}\0${task}\0${attempt}`

// The entries of one install's log file in file order, with the filters applied.
function readFileEntries(dataDir, { task, session, since }) {
  let text
  try {
    text = fs.readFileSync(logFile(dataDir), 'utf8')
  } catch {
    return []
  }
  const entries = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    if (entry.time !== undefined && entry.time < since) continue
    if (entry.time === undefined && since > 0) continue
    if (task !== null && entry.task !== task && entry.id !== task) continue
    if (session !== null && entry.session !== session) continue
    entries.push(entry)
  }
  return entries
}

const timeOf = (entry) => (typeof entry.time === 'number' ? entry.time : 0)

// Entries in file order with time >= since, filtered by task and session, from this install's log alone. The ladder reads
// its state from here: a task id is only unique within an install, so another install's entries must not count for it.
// Skips unreadable lines; returns [] when no file exists.
function readEntries(dataDir, { task = null, session = null, since = 0 } = {}) {
  return readFileEntries(dataDir, { task, session, since })
}

// The same entries from the log of every install (run.installDirs), for a report (issue #114). One install's log is in
// file order; when more than one holds entries they are merged in time order. An entry that an earlier install's log
// holds too (an identical line) is left out, so a copy counts once.
function readAllEntries(dataDir, { task = null, session = null, since = 0 } = {}) {
  const earlier = new Set()
  const sources = []
  for (const dir of run.installDirs(dataDir)) {
    const entries = readFileEntries(dir, { task, session, since })
    const fresh = entries.filter((entry) => !earlier.has(JSON.stringify(entry)))
    for (const entry of entries) earlier.add(JSON.stringify(entry))
    if (fresh.length > 0) sources.push(fresh)
  }
  if (sources.length <= 1) return sources[0] ?? []
  return sources.flat().sort((a, b) => timeOf(a) - timeOf(b))
}

// The earlier work a rung or a rise builds on, for both the prompt and any carried patch, from one log entry:
// the latest answer recorded on Claude, or otherwise the latest result. A result carries its patch when the patch file
// still exists, and only its description when the file is gone; a result with an answer carries that answer.
function previousWork(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'answer' && typeof e.text === 'string' && e.text.trim()) return { text: e.text, patch: null }
    if (e.kind !== 'result') continue
    if (typeof e.patch === 'string' && e.patch) {
      const patch = fs.existsSync(e.patch) ? e.patch : null
      const text = patch
        ? `The patch of your previous attempt is ${e.patch}. It is not applied in your worktree: before anything else, run \`git apply ${e.patch}\` there, and go on from that work. Only when it does not apply, rebuild what it describes.`
        : `The patch of your previous attempt is unavailable: ${e.patch}. Rebuild that work.`
      return { text, patch }
    }
    if (typeof e.answer === 'string' && e.answer) {
      let text
      try { text = fs.readFileSync(e.answer, 'utf8') } catch { /* the answer may have been removed */ }
      return { text: text && text.trim() ? text : `Your previous answer is in ${e.answer}`, patch: null }
    }
  }
  return null
}

// Session and task identifiers use the same safe filename alphabet. The length prefix keeps
// separators inside either identifier from producing the same key for different pairs.
function fileKey(session, id) {
  const valid = /^[A-Za-z0-9_-]+$/
  if (typeof id !== 'string' || !valid.test(id) || (session != null && (typeof session !== 'string' || !valid.test(session)))) throw new Error('invalid delegate session or task id')
  return session == null ? id : `${session.length}-${session}--${id}`
}

// A launch entry in the delegate log that opened an attempt (not a refused relaunch).
const isLaunch = (entry) => entry.kind === 'launch' && entry.launchKind !== 'refused'

// Extracts the one-unit runId from a finished `result` entry's branch (`aether/<runId>/<unit>`)
// or worktree (`.../.aether/worktrees/<runId>/<unit>`). Returns null when absent or invalid.
function resultRunId(entry) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.branch === 'string') {
    const match = /^aether\/([^/]+)\/[^/]+$/.exec(entry.branch)
    if (match && run.isRunId(match[1])) return match[1]
  }
  if (typeof entry.worktree === 'string') {
    const runDir = path.dirname(entry.worktree)
    const candidate = path.basename(runDir)
    if (path.basename(path.dirname(runDir)) === 'worktrees' && run.isRunId(candidate)) return candidate
  }
  return null
}

// Reads the brief file written for a delegate attempt across all install data directories.
function attemptBriefText(dataDir, session, task, attempt) {
  if (!Number.isInteger(attempt)) return null
  let key
  try {
    key = fileKey(session ?? null, task)
  } catch {
    return null
  }
  const rel = path.join('delegates', 'briefs', `${key}-${attempt}.md`)
  for (const dir of run.installDirs(dataDir)) {
    try {
      return fs.readFileSync(path.join(dir, rel), 'utf8')
    } catch {
      // Try the next install directory.
    }
  }
  return null
}

// Summarizes editing delegate attempts from the log:
// - `byRunId`: Map<runId, resultTime> for `result` entries that carry a branch or worktree.
// - `attempts`: editing launches paired with their `result` (or `resultTime: null` while in flight).
function delegateAttemptWindows(dataDir) {
  const entries = readAllEntries(dataDir)
  const byRunId = new Map()
  const results = new Map()
  const ended = new Set()
  for (const entry of entries) {
    if (entry.kind === 'ended' && typeof entry.task === 'string' && Number.isInteger(entry.attempt)) {
      ended.add(attemptKey(entry.session ?? null, entry.task, entry.attempt))
      continue
    }
    if (entry.kind !== 'result' || typeof entry.time !== 'number' || !Number.isFinite(entry.time)) continue
    const runId = resultRunId(entry)
    if (runId) {
      const prev = byRunId.get(runId)
      if (prev === undefined || entry.time > prev) byRunId.set(runId, entry.time)
    }
    if (typeof entry.task === 'string' && Number.isInteger(entry.attempt)) {
      const key = attemptKey(entry.session ?? null, entry.task, entry.attempt)
      const prev = results.get(key)
      if (!prev || entry.time >= prev.time) results.set(key, { time: entry.time, runId })
    }
  }
  const attempts = []
  for (const entry of entries) {
    if (!isLaunch(entry) || entry.edits !== true) continue
    if (typeof entry.time !== 'number' || !Number.isFinite(entry.time)) continue
    if (typeof entry.task !== 'string' || !Number.isInteger(entry.attempt)) continue
    const session = entry.session ?? null
    const key = attemptKey(session, entry.task, entry.attempt)
    const res = results.get(key)
    if (!res && ended.has(key)) continue
    attempts.push({
      session,
      task: entry.task,
      attempt: entry.attempt,
      launchTime: entry.time,
      resultTime: res ? res.time : null,
      runId: res ? res.runId : null,
    })
  }
  return { byRunId, attempts }
}

module.exports = {
  MAX_TEXT,
  logFile,
  appendEntry,
  appendOnce,
  readEntries,
  readAllEntries,
  isLaunch,
  resultRunId,
  attemptBriefText,
  delegateAttemptWindows,
  previousWork,
  fileKey,
}
