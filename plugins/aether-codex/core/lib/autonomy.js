'use strict'

// The owner's standing authorizations for irreversible steps, each verified against the owner's own
// words in a session transcript, and an autonomous run's state and ceilings (hours and USD).
// Everything lives under <mainRoot>/.aether/autonomy/: the registry grants.json, and one folder per run.
// Family: none.

const fs = require('node:fs')
const crypto = require('node:crypto')
const path = require('node:path')
const { ownerMessages, findTranscript } = require('./voice.js')
const { newRunId, isRunId, dataDir: runDataDir, sharedDir: runSharedDir, sharedReadDirs, currentHarness, aetherDir, runDir, isDelegateRunGraph } = require('./run.js')
const { readBrakeSettings, isAetherSession } = require('./session.js')
const { repoPaths, isRepository } = require('./git.js')
const { isObject, sleepSync } = require('./common.js')
const { trustedFile, readTrusted } = require('./skill-rules.js')
const { report: reportRun, runStartOf, readUsage } = require('./report.js')
const { loadPrices, priceEntry } = require('./prices.js')
const { delegateAttemptWindows, attemptBriefText, readAllEntries, isLaunch } = require('./delegate-log.js')
const { leadSpendReading } = require('./spend.js')

const CLASSES = ['merge-main', 'push', 'publish', 'deploy', 'delete', 'credentials', 'paid-call', 'skill-install']
const SCOPES = ['repo', 'session']
const OUTCOMES = ['done', 'ceiling', 'incomplete']
// The `spend` source that a seat-less manual figure of the Lead carries (R32).
const LEAD_SOURCE = 'lead'
const MIN_QUOTE = 12
const RESUME_MARGIN_MS = 120000
const WINDOW_KINDS = ['five_hour', 'seven_day']

const CONFIG_FILE = path.join(__dirname, '..', 'config', 'autonomy.json')
const NO_TRANSCRIPT = 'no transcript for session '
const SOURCE_LABELS = { flag: 'por bandera', plan: 'del plan', owner: 'del dueño', default: 'por defecto' }

function assertClass(cls) {
  if (!CLASSES.includes(cls)) throw new Error(`unknown class: ${cls}`)
}

function assertScope(scope) {
  if (!SCOPES.includes(scope)) throw new Error(`unknown scope: ${scope}`)
}

function assertOutcome(outcome) {
  if (!OUTCOMES.includes(outcome)) throw new Error(`unknown outcome: ${outcome}`)
}

function normalize(text) {
  return String(text).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function findQuote(lines, quote) {
  const wanted = normalize(quote)
  for (const message of ownerMessages(lines, { maxChars: Infinity })) {
    if (normalize(message.text).includes(wanted)) return { time: message.time, text: message.text }
  }
  return null
}

// The lines of a session's transcript, or null when there is none or it cannot be read. `env` locates the harness
// folders, process.env when absent.
function transcriptLines(sessionId, configDir, env) {
  const file = findTranscript(sessionId, { configDir, env })
  if (!file) return null
  try {
    return fs.readFileSync(file, 'utf8').split('\n')
  } catch {
    return null
  }
}

function readSessionRecords(configDir, sessionId, env) {
  const lines = transcriptLines(sessionId, configDir, env)
  if (lines === null) return { found: false, records: [] }
  const records = []
  for (const line of lines) {
    try { records.push(JSON.parse(line)) } catch { /* Ignore malformed transcript lines. */ }
  }
  return { found: true, records }
}

function isHeadlessTranscript(records) {
  return records.some((r) => r && r.entrypoint === 'sdk-cli') &&
    records.every((r) => !r || typeof r.entrypoint !== 'string' || r.entrypoint === 'sdk-cli')
}

const PLAN_HEADING = '## Approved Plan:'

function unwrapAgyPlanText(raw) {
  if (typeof raw !== 'string') return null
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'string') return parsed
    } catch {}
  }
  return raw
}

function approvedPlanEntry(records, latestStarted) {
  const uses = new Set()
  const counted = new Set()
  let matched = null
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (!record || record.isSidechain === true) continue
    if (record.source === 'MODEL' && record.type === 'PLANNER_RESPONSE' && record.status === 'DONE' && Array.isArray(record.tool_calls)) {
      const exitCall = record.tool_calls.find((tc) => tc && tc.name === 'exit_plan_mode')
      if (exitCall) {
        for (let j = i + 1; j < records.length; j++) {
          const next = records[j]
          if (!next) continue
          if (next.type === 'PLANNER_RESPONSE') break
          if (next.type === 'GENERIC' && next.status === 'DONE' && typeof next.content === 'string' && next.content.includes('Plan mode is off.')) {
            const ts = Date.parse(next.created_at || record.created_at || '')
            if (latestStarted === null || (Number.isFinite(ts) && ts > latestStarted)) {
              matched = { planText: unwrapAgyPlanText(exitCall.args?.plan) }
            }
            break
          }
        }
      }
    }
    const content = record.message && record.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (record.type === 'assistant' && block.type === 'tool_use' && block.name === 'ExitPlanMode' && typeof block.id === 'string') uses.add(block.id)
      if (record.type !== 'user' || block.type !== 'tool_result' || !uses.has(block.tool_use_id) || counted.has(block.tool_use_id) || block.is_error === true) continue
      const texts = typeof block.content === 'string' ? [block.content] : Array.isArray(block.content) ? block.content.filter((part) => part && part.type === 'text' && typeof part.text === 'string').map((part) => part.text) : []
      if (texts.some((text) => text.startsWith('User has approved your plan.') || text.includes('\nUser has approved your plan.'))) {
        counted.add(block.tool_use_id)
        if (latestStarted === null || Date.parse(record.timestamp) > latestStarted) {
          const joined = texts.join('\n')
          const idx = joined.indexOf(PLAN_HEADING)
          matched = { planText: idx === -1 ? null : joined.slice(idx + PLAN_HEADING.length).trim() }
        }
      }
    }
  }
  return matched
}

function hasApprovedPlanMode(records, latestStarted) {
  return approvedPlanEntry(records, latestStarted) !== null
}

function approvedPlanText(records, latestStarted) {
  const entry = approvedPlanEntry(records, latestStarted)
  return entry ? entry.planText : null
}

function parsePlanNumber(raw) {
  let s = String(raw).trim()
  const hasDot = s.includes('.')
  const hasComma = s.includes(',')
  if (hasDot && hasComma) {
    // The last separator is the decimal one; the other groups thousands.
    const decimal = s.lastIndexOf('.') > s.lastIndexOf(',') ? '.' : ','
    const thousands = decimal === '.' ? ',' : '.'
    s = s.split(thousands).join('')
    if (decimal === ',') s = s.replace(',', '.')
  } else if (hasComma) {
    // A 3-digit group after `,` is thousands (`1,000`); otherwise it is a decimal (`12,5`).
    if (/^\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, '')
    else s = s.replace(',', '.')
  } else if (hasDot) {
    // A 3-digit group after `.` is thousands (`1.000`); otherwise it is a decimal (`12.5`).
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '')
  }
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? n : null
}

function collectUniqueNumbers(text, regex) {
  const values = new Set()
  const raws = []
  for (const match of text.matchAll(regex)) {
    const n = parsePlanNumber(match[1])
    if (n === null) continue
    values.add(n)
    const raw = match[0].trim()
    if (!raws.includes(raw)) raws.push(raw)
  }
  return { values, raws }
}

function resolvePlanKind(found, kind, unreadable) {
  if (found.values.size === 1) return [...found.values][0]
  unreadable.push(kind)
  return null
}

// The ceilings live on the ceilings line only: one line, optionally a list
// item and optionally bold, labelled `Topes:` or `Ceilings:`
// (case-insensitive), with one hours figure and one dollar figure. The bold
// may close before or after the colon (`**Topes:**`, `**Topes**:` or plain
// `Topes:`). Figures elsewhere in the plan, such as the cost and time
// estimates, are not read. A plan with no such line names no ceilings; a
// line that exists but holds zero or several distinct figures of a kind
// leaves that kind unreadable (`hasLine` tells the two apart).
function ceilingsFromPlan(text) {
  if (typeof text !== 'string' || !text.trim()) return { hours: null, usd: null, unreadable: [], figures: { hours: [], usd: [] }, hasLine: false }
  const matches = text
    .split('\n')
    .map((row) => row.match(/^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*)?\s*(topes|ceilings)\s*(?:\*\*)?\s*:(?:\*\*)?\s*([\s\S]*)$/i))
    .filter(Boolean)
  if (matches.length === 0) return { hours: null, usd: null, unreadable: [], figures: { hours: [], usd: [] }, hasLine: false }
  const line = matches.map((match) => match[2]).join('\n')
  const num = '((?:\\d+(?:[.,]\\d+)*))'
  const hoursRe = new RegExp(`(?<![\\p{L}\\p{N}.$,])${num}\\s*(?:horas?|hours?|h)(?![\\p{L}\\p{N}])`, 'giu')
  const usdPrefixRe = new RegExp(`(?<![\\p{L}\\p{N}])(?:US\\s*\\$|USD|\\$)\\s*${num}(?![\\p{L}\\p{N}]|[.,]\\d)`, 'giu')
  const usdSuffixRe = new RegExp(`(?<![\\p{L}\\p{N}.$,])${num}\\s*(?:d[oó]lares|d[oó]lar|dollars?)(?![\\p{L}\\p{N}])`, 'giu')

  const hoursFound = collectUniqueNumbers(line, hoursRe)
  const usdFound = (() => {
    const values = new Set()
    const raws = []
    for (const regex of [usdPrefixRe, usdSuffixRe]) {
      const found = collectUniqueNumbers(line, regex)
      for (const value of found.values) values.add(value)
      for (const raw of found.raws) if (!raws.includes(raw)) raws.push(raw)
    }
    return { values, raws }
  })()
  const unreadable = []
  const hours = resolvePlanKind(hoursFound, 'hours', unreadable)
  const usd = resolvePlanKind(usdFound, 'usd', unreadable)
  return { hours, usd, unreadable, figures: { hours: hoursFound.raws, usd: usdFound.raws }, hasLine: true }
}

const NEGATED_REASON = "the quote is in a negated clause of the owner's message"

// Single-word negators, folded without accents or capitals. `do not` is checked as a
// word pair; `sin` and `without` are not negators.
const SINGLE_NEGATORS = new Set([
  'no', 'nunca', 'jamas', 'tampoco', 'ni', 'not', 'never',
  "don't", 'dont', "doesn't", 'cannot', "can't", "won't",
])

// Words that end a clause, compared case-insensitively. `mas` is not one of them: typed without its accent it is
// the common «más» (more), and «ya no hagas mas push» must stay negated. Negators above keep the accent folding.
const CLAUSE_WORDS = new Set(['pero', 'sino', 'aunque', 'but', 'however', 'although'])

function foldClause(word) {
  return String(word).normalize('NFC').toLowerCase()
}

function foldNeg(text) {
  return String(text).normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().replace(/[’‘]/gu, "'")
}

const WORD_CHAR = /[A-Za-z0-9\u00C0-\u024F\u1E00-\u1EFF'’]/
const WORD_SOURCE = "[A-Za-z0-9\\u00C0-\\u024F\\u1E00-\\u1EFF'’]+"

function foldedWordsOf(text) {
  const found = String(text).match(new RegExp(WORD_SOURCE, 'gu')) || []
  return found.map((word) => foldNeg(word))
}

// The clause of text around index: from the end of the previous separator to the
// start of the next one. Separators are `.`, `;`, `:`, `!`, `?`, `,`, a line break
// or a clause word. An index inside a separator reads as an empty clause start.
function clauseAround(text, index) {
  const splits = []
  const punct = /[.;:!?,\n\r]+/g
  let hit
  while ((hit = punct.exec(text)) !== null) splits.push([hit.index, hit.index + hit[0].length])
  const words = new RegExp(WORD_SOURCE, 'gu')
  while ((hit = words.exec(text)) !== null) {
    if (CLAUSE_WORDS.has(foldClause(hit[0]))) splits.push([hit.index, hit.index + hit[0].length])
  }
  splits.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
  let start = 0
  for (const [from, to] of splits) {
    if (index < from) return [start, from]
    if (index < to) return [to, to]
    start = Math.max(start, to)
  }
  return [start, text.length]
}

// Whether the appearance of quote at index in text is negated: a negator in its
// clause before the appearance, a negator as the quote's first word, or `ni`
// anywhere in the quote. A `no` inside the quote past its first word does not negate.
function occurrenceNegated(text, index, quote) {
  // A quote that starts in the middle of a word ('o hagas push a origin' out of 'No hagas push a origin') is read with
  // the whole word it cuts: the negator it removed must not hide.
  let start = index
  while (start > 0 && WORD_CHAR.test(text[start - 1])) start -= 1
  const quoteWords = foldedWordsOf(text.slice(start, index) + quote)
  if (quoteWords.length > 0 && SINGLE_NEGATORS.has(quoteWords[0])) return true
  if (quoteWords.length > 1 && quoteWords[0] === 'do' && quoteWords[1] === 'not') return true
  if (quoteWords.includes('ni')) return true
  const [from] = clauseAround(text, start)
  const before = foldedWordsOf(text.slice(Math.min(from, start), start))
  for (const word of before) {
    if (SINGLE_NEGATORS.has(word)) return true
  }
  for (let i = 0; i + 1 < before.length; i++) {
    if (before[i] === 'do' && before[i + 1] === 'not') return true
  }
  return false
}

// A complete first-person postponement can end immediately before a separate
// imperative (#368). Allow this boundary only for starting work, never for a
// grant, renewal or an irreversible action. Both phrases must stand on their own.
function separateWorkOrder(text, index, match) {
  const [from] = clauseAround(text, index)
  const previous = foldNeg(text.slice(from, index)).trim()
  if (!/^(?:yo\s+)?no\s+(?:(?:la|lo|las|los)\s+)?voy\s+a\s+(?:hacer(?:la|lo|las|los)?|implementar(?:la|lo|las|los)?)\s+(?:aun|todavia|ahora)$/.test(previous)) return false
  const order = foldNeg(text.slice(index)).trim()
  if (!/^traba?ja\s+aut[o]?nomamente\s+en\s+\p{L}/u.test(order)) return false
  if (foldNeg(match).trim() !== order.replace(/[.!]+$/, '') && foldNeg(match).trim() !== order) return false
  return !/[?¿"'«»“”\x60]/u.test(text) && !foldedWordsOf(order).some(w => SINGLE_NEGATORS.has(w))
}

// verifyQuote, with the transcript lines supplied by linesOf(sessionId).
function verifyWith(sessionId, quote, linesOf, { allowNegation = false, all = false, starting = false } = {}) {
  if (Array.from(normalize(quote)).length < MIN_QUOTE) return { ok: false, reason: `the quote must have at least ${MIN_QUOTE} characters` }
  const lines = linesOf(sessionId)
  if (lines === null) return { ok: false, reason: `${NO_TRANSCRIPT}${sessionId}` }
  const wanted = normalize(quote)
  const pattern = new RegExp(
    wanted.split(' ').map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'),
    'gi',
  )
  let seen = false
  const times = []
  for (const message of ownerMessages(lines, { maxChars: Infinity })) {
    if (!normalize(message.text).includes(wanted)) continue
    seen = true
    if (allowNegation) {
      if (!all) return { ok: true, time: message.time }
      times.push(message.time)
      continue
    }
    // NFC so the pattern and the clause analysis see the same composed words
    // the normalize/includes check above saw; a quote the pattern cannot
    // locate stays refused instead of failing open.
    const nfc = message.text.normalize('NFC')
    pattern.lastIndex = 0
    let plain = false
    let hit
    while ((hit = pattern.exec(nfc)) !== null) {
      if (!occurrenceNegated(nfc, hit.index, quote) || (starting && separateWorkOrder(nfc, hit.index, hit[0]))) plain = true
      if (hit[0].length === 0) pattern.lastIndex += 1
      if (plain) break
    }
    if (plain) {
      if (!all) return { ok: true, time: message.time }
      times.push(message.time)
    }
  }
  if (times.length) return { ok: true, time: times[0], times }
  if (!seen) return { ok: false, reason: `the quote is not in the owner's messages of session ${sessionId}` }
  return { ok: false, reason: NEGATED_REASON }
}

function verifyQuote(sessionId, quote, { configDir, allowNegation = false, all = false, env } = {}) {
  return verifyWith(sessionId, quote, (id) => transcriptLines(id, configDir, env), { allowNegation, all })
}

// A grant's status, reading each session's transcript at most once per statusReader.
function statusReader(configDir, env) {
  const cache = new Map()
  const linesOf = (id) => {
    if (!cache.has(id)) cache.set(id, transcriptLines(id, configDir, env))
    return cache.get(id)
  }
  return (grant) => {
    const result = verifyWith(grant.session, grant.quote, linesOf)
    if (result.ok) return 'verified'
    return result.reason.startsWith(NO_TRANSCRIPT) ? 'transcript-gone' : 'invalid'
  }
}

function autonomyDir(mainRoot) {
  return path.join(mainRoot, '.aether', 'autonomy')
}

function grantsPath(mainRoot) {
  return path.join(autonomyDir(mainRoot), 'grants.json')
}

function runPaths(mainRoot, id) {
  const dir = path.join(autonomyDir(mainRoot), id)
  return { dir, runFile: path.join(dir, 'run.json'), diary: path.join(dir, 'diary.md'), brief: path.join(dir, 'brief.md') }
}

// Reads a JSON file; anything that cannot be read or parsed throws, and check(value) may reject its shape.
function readJsonFile(file, check = () => null) {
  let value
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`cannot read ${path.resolve(file)}: ${err.message}`)
  }
  const problem = check(value)
  if (problem) throw new Error(`cannot read ${path.resolve(file)}: ${problem}`)
  return value
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

const isPositive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0

function loadCeilings() {
  const config = readJsonFile(CONFIG_FILE, (v) =>
    isObject(v) && isPositive(v.hours) && isPositive(v.usd) ? null : 'hours and usd must be positive numbers',
  )
  return { hours: config.hours, usd: config.usd }
}

function readGrants(mainRoot) {
  const file = grantsPath(mainRoot)
  if (!fs.existsSync(file)) return { grants: [], revoked: [] }
  const registry = readJsonFile(file, (v) =>
    isObject(v) && Array.isArray(v.grants) && Array.isArray(v.revoked) ? null : 'grants and revoked must be arrays',
  )
  return { grants: registry.grants, revoked: registry.revoked }
}

function writeGrants(mainRoot, registry) {
  writeJsonFile(grantsPath(mainRoot), { grants: registry.grants, revoked: registry.revoked })
}

// How long a writer waits for a registry lock another one holds, and how often it looks again.
const LOCK_WAIT_MS = 2000
const LOCK_POLL_MS = 25
// The marker a lock holds: the owner's pid, its start time where /proc gives one, and a random part.
const LOCK_MARKER = /^([1-9][0-9]*)(?:-(0|[1-9][0-9]*))?-[0-9a-f]{32}$/

// The state and the start time (clock ticks since boot, field 22 of /proc/<pid>/stat) of process `pid`, or null where
// /proc gives none: not Linux, or no such process. The command name can hold spaces and parentheses.
function processIdentity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(/\s+/)
    return /^(0|[1-9][0-9]*)$/.test(fields[19] ?? '') ? { state: fields[0], start: fields[19] } : null
  } catch {
    return null
  }
}

// Whether the process that wrote a marker is gone: no such process, a zombie, or another process under its pid (the
// start time differs). With no start time to compare, only a pid with no process counts as gone.
function lockOwnerGone(pid, start) {
  const current = processIdentity(pid)
  if (current && (current.state === 'Z' || (start !== undefined && current.start !== start))) return true
  try { process.kill(pid, 0) } catch (err) { return err.code === 'ESRCH' }
  return false
}

// Remove only the observed marker. A successor publishes a nonempty directory,
// so even a delayed cleanup cannot remove its lock.
function removeGrantsLockMarker(lock, marker) {
  try { fs.unlinkSync(path.join(lock, marker)) } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  try { fs.rmdirSync(lock) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
}

// { free: true } when the lock can be taken again (it was gone, empty, or its dead owner's marker was removed);
// otherwise { free: false, owner } with the pid that holds it, or null when its content names none.
function recoverGrantsLock(lock) {
  let markers
  try { markers = fs.readdirSync(lock, { withFileTypes: true }) } catch (err) {
    if (err.code === 'ENOENT') return { free: true }
    if (err.code === 'ENOTDIR') return { free: false, owner: null }
    throw err
  }
  if (markers.length === 0) return { free: true }
  const match = markers.length === 1 && markers[0].isFile() ? LOCK_MARKER.exec(markers[0].name) : null
  if (!match || Number(match[1]) > 0x7fffffff) return { free: false, owner: null }
  const pid = Number(match[1])
  if (!lockOwnerGone(pid, match[2])) return { free: false, owner: pid }
  removeGrantsLockMarker(lock, markers[0].name)
  return { free: true }
}

function lockedError(lock, owner) {
  const who = owner === null ? 'held by an unknown owner' : `held by process ${owner}`
  return new Error(`grants registry is locked; retry the operation (lock: ${lock}, ${who}; remove it only when no aether-autonomy command is running)`)
}

// Publish the marker and directory together, so a live owner is always visible. A busy lock is waited for briefly.
function withGrantsLock(mainRoot, action, { waitMs = LOCK_WAIT_MS } = {}) {
  const lock = grantsPath(mainRoot) + '.lock'
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  const start = processIdentity(process.pid)?.start
  const marker = `${process.pid}${start === undefined ? '' : `-${start}`}-${crypto.randomBytes(16).toString('hex')}`
  const staging = fs.mkdtempSync(lock + '-')
  try {
    fs.writeFileSync(path.join(staging, marker), '')
    const deadline = Date.now() + waitMs
    let retriedNow = false
    for (;;) {
      try { fs.renameSync(staging, lock) } catch (err) {
        // A lock that is not a directory is not one of ours and no wait frees it.
        if (err.code === 'ENOTDIR' || err.code === 'EISDIR') throw lockedError(lock, null)
        if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err
        const held = recoverGrantsLock(lock)
        // A lock just freed is taken at once; otherwise look again after a pause, until the deadline.
        if (held.free && !retriedNow) {
          retriedNow = true
          continue
        }
        retriedNow = false
        if (Date.now() >= deadline) throw lockedError(lock, held.owner ?? null)
        sleepSync(LOCK_POLL_MS)
        continue
      }
      try { return action() } finally { removeGrantsLockMarker(lock, marker) }
    }
  } finally {
    removeGrantsLockMarker(staging, marker)
  }
}

function grant(mainRoot, { class: cls, quote, session, scope = 'repo' }, { configDir, now = Date.now(), env, lockWaitMs } = {}) {
  assertClass(cls)
  assertScope(scope)
  const verified = verifyQuote(session, quote, { configDir, env })
  if (!verified.ok) return { ok: false, reason: verified.reason }
  return withGrantsLock(mainRoot, () => {
    const registry = readGrants(mainRoot)
    const record = { class: cls, scope, quote, harness: currentHarness(env), session, time: verified.time, added: new Date(now).toISOString() }
    registry.grants.push(record)
    writeGrants(mainRoot, registry)
    return { ok: true, grant: record }
  }, { waitMs: lockWaitMs })
}

function revoke(mainRoot, { class: cls, quote, session, all = false }, { configDir, now = Date.now(), env, lockWaitMs } = {}) {
  assertClass(cls)
  const verified = verifyQuote(session, quote, { configDir, allowNegation: true, env })
  if (!verified.ok) return { ok: false, reason: verified.reason }
  return withGrantsLock(mainRoot, () => {
    const registry = readGrants(mainRoot)
    // The narrow form (the default, for the one-time procedure) removes only this
    // session's session-scoped grants of the class. Repository grants and other
    // sessions' grants stay; removing every grant of the class takes `all`.
    const kept = registry.grants.filter(
      (g) => g.class !== cls || (!all && !(g.scope === 'session' && g.session === session)),
    )
    const revocation = {
      class: cls,
      quote,
      session,
      all: Boolean(all),
      time: verified.time,
      added: new Date(now).toISOString(),
      removed: registry.grants.length - kept.length,
    }
    writeGrants(mainRoot, { grants: kept, revoked: [...registry.revoked, revocation] })
    return { ok: true, revocation }
  }, { waitMs: lockWaitMs })
}

function check(mainRoot, cls, { session = null, configDir, env } = {}) {
  assertClass(cls)
  const { grants } = readGrants(mainRoot)
  const statusOf = statusReader(configDir, env)
  for (let i = grants.length - 1; i >= 0; i--) {
    const g = grants[i]
    if (g.class !== cls) continue
    const covers = g.scope === 'repo' || (g.scope === 'session' && typeof session === 'string' && g.session === session)
    if (!covers) continue
    const status = statusOf(g)
    if (status !== 'invalid') return { ...g, status }
  }
  return null
}

function list(mainRoot, { configDir, env } = {}) {
  const { grants, revoked } = readGrants(mainRoot)
  const statusOf = statusReader(configDir, env)
  return { grants: grants.map((g) => ({ ...g, status: statusOf(g) })), revoked }
}

function readRun(file) {
  return readJsonFile(file, (v) => (isObject(v) && Array.isArray(v.spend) ? null : 'a run must be an object with a spend array'))
}

function quarantine(mainRoot, { target, id = null }, { now = Date.now() } = {}) {
  let from
  let file
  if (target === 'grants') {
    from = grantsPath(mainRoot)
    file = from
    if (!fs.existsSync(file)) return { ok: false, reason: 'there is no grants.json to set aside' }
  } else if (target === 'run') {
    if (typeof id !== 'string' || !/^auto-[0-9]{8}-[0-9]{6}-[0-9a-f]+$/.test(id)) return { ok: false, reason: 'invalid run id' }
    from = path.join(autonomyDir(mainRoot), id)
    file = path.join(from, 'run.json')
    if (!fs.existsSync(file)) return { ok: false, reason: 'there is no run.json to set aside' }
  } else {
    return { ok: false, reason: 'invalid quarantine target' }
  }

  let readable = true
  try {
    if (target === 'grants') readGrants(mainRoot)
    else readRun(file)
  } catch {
    readable = false
  }
  if (readable) return { ok: false, reason: target === 'grants'
    ? 'grants.json is readable; use aether-autonomy grant, revoke and end'
    : 'the run is readable; use aether-autonomy end' }

  const date = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  const broken = path.join(mainRoot, '.aether', 'broken-runs')
  fs.mkdirSync(broken, { recursive: true })
  let to
  do {
    to = path.join(broken, `${target === 'grants' ? 'grants.json' : id}-${stamp}-${crypto.randomBytes(2).toString('hex')}`)
  } while (fs.existsSync(to))
  fs.renameSync(from, to)
  return { ok: true, from, to }
}

// A run written before the quota brake has none of its fields; it reads as if they were empty.
function ensureBrakeFields(run) {
  if (run.brakeOff === undefined) run.brakeOff = null
  if (!Array.isArray(run.quotaPauses)) run.quotaPauses = []
  if (!Array.isArray(run.quotaCrossings)) run.quotaCrossings = []
  return run
}

// Each run and the folder it lives in (its files are written there, whatever its id says).
function * runs(mainRoot) {
  const root = autonomyDir(mainRoot)
  if (!fs.existsSync(root)) return
  const names = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  for (const name of names) {
    const paths = runPaths(mainRoot, name)
    if (!fs.existsSync(paths.runFile)) continue
    yield { run: ensureBrakeFields(readRun(paths.runFile)), paths }
  }
}

function openRuns(mainRoot) {
  const list = []
  for (const item of runs(mainRoot)) {
    if (item.run.ended === null) list.push(item)
  }
  return list
}

function runsSummary(open) {
  return open.map(({ run }) => ({ id: run.id, session: run.session ?? null }))
}

function formatRunList(open, limit = Infinity) {
  const shown = open.slice(0, limit)
  const text = shown.map(({ run }) => `${run.id} (session ${run.session || 'unknown'})`).join(', ')
  return open.length > limit ? `${text}, and ${open.length - limit} more` : text
}

function ambiguousMessage(open) {
  return `more than one run is open and this call does not say which is its own: ${formatRunList(open)}; name one with aether-autonomy status <id> or aether-autonomy end <id> --outcome incomplete, or pass --session <id>`
}

function foreignMessage(session, open) {
  const continues = open.map(({ run }) => `aether-autonomy continue ${run.id}`).join(' or ')
  const ends = open.map(({ run }) => `aether-autonomy end ${run.id} --outcome incomplete`).join(' or ')
  return `session ${session} has no run open; open runs: ${formatRunList(open)}; if one is yours from a restarted session, continue it with: ${continues}; otherwise close an old run with: ${ends}`
}

function selectRun(mainRoot, { session = null, id = null } = {}) {
  const open = openRuns(mainRoot)
  const list = runsSummary(open)
  if (id !== null && id !== undefined) {
    for (const item of runs(mainRoot)) {
      if (item.run.id !== id && path.basename(item.paths.dir) !== id) continue
      if (item.run.ended === null) return { ok: true, item }
      return { ok: false, code: 'not-open', message: `run ${id} is not open`, runs: list }
    }
    return { ok: false, code: 'unknown-id', message: `no run ${id}`, runs: list }
  }
  if (!open.length) return { ok: false, code: 'no-run', message: 'no open run', runs: [] }
  if (session) {
    const own = open.filter((item) => item.run.session === session)
    if (own.length) return { ok: true, item: own[own.length - 1] }
    if (open.length === 1 && !open[0].run.session) return { ok: true, item: open[0] }
    if (open.every((item) => !item.run.session)) {
      return { ok: false, code: 'ambiguous', message: ambiguousMessage(open), runs: list }
    }
    const result = { ok: false, code: 'foreign', message: foreignMessage(session, open), runs: list }
    if (open.length === 1) result.item = open[0]
    return result
  }
  if (open.length === 1) return { ok: true, item: open[0] }
  return { ok: false, code: 'ambiguous', message: ambiguousMessage(open), runs: list }
}

function runsFor(mainRoot, session) {
  const open = openRuns(mainRoot)
  const picked = selectRun(mainRoot, { session })
  const own = picked.ok ? picked.item : null
  const others = own ? open.filter((item) => item.paths.dir !== own.paths.dir) : open
  return { own, others }
}

function runSessions(run) {
  const prev = Array.isArray(run && run.previousSessions) ? run.previousSessions : []
  return new Set([run && run.session, ...prev].filter((s) => typeof s === 'string' && s !== ''))
}

function latestSessionRunStart(mainRoot, session) {
  let latest = null
  for (const { run } of runs(mainRoot)) {
    if (!runSessions(run).has(session)) continue
    const started = Date.parse(run.started)
    if (!Number.isFinite(started)) return Infinity
    if (latest === null || started > latest) latest = started
  }
  return latest
}

function ceiling(flagValue, planValue, fallback) {
  if (flagValue !== null && flagValue !== undefined) {
    if (!isPositive(flagValue)) throw new Error(`invalid ceiling: ${flagValue}`)
    return { value: flagValue, source: 'flag' }
  }
  if (planValue !== null && planValue !== undefined) {
    if (!isPositive(planValue)) throw new Error(`invalid ceiling: ${planValue}`)
    return { value: planValue, source: 'plan' }
  }
  return { value: fallback, source: 'default' }
}

function diarySkeleton(run) {
  const { hours, usd, source } = run.ceilings
  return [
    `# Corrida ${run.id}`,
    '',
    '## Intención',
    '',
    `> ${run.quote}`,
    `— permiso del dueño, ${run.quoteTime}`,
    '',
    '## Topes',
    '',
    `- Horas: ${hours} (${SOURCE_LABELS[source.hours]})`,
    `- USD: ${usd === null ? 'ilimitado' : usd} (${SOURCE_LABELS[source.usd]})`,
    '',
    '## Decisiones',
    '',
    '## Descubrimientos',
    '',
    '## Espera tu sí',
    '',
    '## Propuestas',
    '',
    '## Estado',
    '',
  ].join('\n')
}

function start(mainRoot, { quote, session, hours = null, usd = null } = {}, { configDir, dataDir, now = Date.now(), env } = {}) {
  const defaults = loadCeilings()
  if (hours !== null && hours !== undefined && !isPositive(hours)) throw new Error(`invalid ceiling: ${hours}`)
  if (usd !== null && usd !== undefined && !isPositive(usd)) throw new Error(`invalid ceiling: ${usd}`)
  const sel = selectRun(mainRoot, { session })
  if (sel.ok && (!session || sel.item.run.session === session)) {
    throw new Error(`run ${sel.item.run.id} is already open`)
  }
  const verified = verifyWith(session, quote, id => transcriptLines(id, configDir, env), { starting: true })
  if (!verified.ok) return { ok: false, reason: verified.reason }
  const { records } = readSessionRecords(configDir, session, env)
  const latestStart = latestSessionRunStart(mainRoot, session)
  if (isAetherSession(resolveDataDir(dataDir, env), session)) {
    if (!isHeadlessTranscript(records) && !hasApprovedPlanMode(records, latestStart)) {
      return { ok: false, reason: 'interactive session requires an approved plan in plan mode (ExitPlanMode) before starting an autonomous run; present the plan in plan mode and wait for the owner to approve it before running aether-autonomy start' }
    }
  }
  const planText = approvedPlanText(records, latestStart)
  const planCeilings = planText !== null ? ceilingsFromPlan(planText) : { hours: null, usd: null, unreadable: [], figures: { hours: [], usd: [] }, hasLine: false }
  const h = ceiling(hours, planCeilings.hours, defaults.hours)
  const u = ceiling(usd, planCeilings.usd, defaults.usd)
  const notices = []
  if (h.source === 'flag' && planCeilings.hours !== null && h.value !== planCeilings.hours) {
    notices.push(`--hours ${h.value} overrides the approved plan's ${planCeilings.hours} h`)
  }
  if (u.source === 'flag' && planCeilings.usd !== null && u.value !== planCeilings.usd) {
    notices.push(`--usd ${u.value} overrides the approved plan's US$ ${planCeilings.usd}`)
  }
  // A kind the plan's ceilings line holds no readable figure of is unreadable
  // too (a label-only line leaves both kinds unreadable): the notice says the
  // plan named a ceilings line that start could not read, once even when both
  // kinds are missing.
  let unreadableLineNoticed = false
  for (const kind of planCeilings.unreadable) {
    const source = kind === 'hours' ? h.source : u.source
    if (source === 'default') {
      const named = (planCeilings.figures && planCeilings.figures[kind]) || []
      if (named.length) {
        notices.push(`the approved plan named ${named.join(' and ')}, but start opened with the default ceilings`)
      } else if (planCeilings.hasLine && !unreadableLineNoticed) {
        notices.push('the approved plan named a ceilings line that start could not read, but start opened with the default ceilings')
        unreadableLineNoticed = true
      } else if (!planCeilings.hasLine) {
        notices.push(`the approved plan named no ${kind} figure, but start opened with the default ceilings`)
      }
    }
  }
  const run = {
    id: `auto-${newRunId(new Date(now))}`,
    session,
    harness: currentHarness(env),
    quote,
    quoteTime: verified.time,
    started: new Date(now).toISOString(),
    ceilings: { hours: h.value, usd: u.value, source: { hours: h.source, usd: u.source } },
    ceilingChanges: [],
    spend: [],
    brakeOff: null,
    quotaPauses: [],
    quotaCrossings: [],
    ended: null,
    outcome: null,
  }
  const paths = runPaths(mainRoot, run.id)
  fs.mkdirSync(autonomyDir(mainRoot), { recursive: true })
  // Not recursive: an id that already has a folder is an error, never an overwrite.
  fs.mkdirSync(paths.dir)
  writeJsonFile(paths.runFile, run)
  fs.writeFileSync(paths.diary, diarySkeleton(run))
  const out = { ok: true, run, runFile: paths.runFile, diary: paths.diary }
  if (notices.length) out.notices = notices
  return out
}

// R20: a relative quote asks for an amount to add to the current ceiling. The owner's
// number is relative when an extend verb comes before it with no preposition of total
// between them («amplío 8 hrs», «aumenta 8 horas»), or when more, extra or additional
// follows it («48 horas más»). «el techo es de 40 h» and «amplía a 40 h» are absolute.
const EXTEND_WORDS = new Set([
  'amplio', 'amplia', 'amplias', 'ampliar', 'ampliame', 'ampliale', 'amplialo', 'aumenta', 'aumento', 'aumentar', 'aumentame', 'aumentale',
  'extiende', 'extiendo', 'extender', 'extiendeme', 'extiendelo', 'extiendela', 'extend', 'add', 'increase', 'raise', 'expand',
  'sube', 'subir', 'subeme', 'subele', 'suma', 'sumar', 'sumame', 'sumale', 'agrega', 'agregar', 'agregame', 'agregale',
  'anade', 'anadir', 'anademe', 'anadele', 'incrementa', 'incremento', 'incrementar', 'incrementame', 'incrementale',
])
const TOTAL_PREPOSITIONS = new Set(['a', 'al', 'hasta', 'de', 'para', 'to', 'until', 'till', 'at'])
const MORE_WORDS = new Set(['mas', 'extra', 'extras', 'adicional', 'adicionales', 'more', 'additional'])
// «otras 8 horas», «another 8 hours»: the word right before the number asks for more of it.
const ANOTHER_WORDS = new Set(['otras', 'otros', 'another'])

// Words without accents, lowercase; a number keeps its decimal separator.
function quoteWords(text) {
  return String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().match(/\p{L}+|\d+(?:[.,]\d+)?/gu) || []
}

function extendsBefore(words, index) {
  for (let j = index - 1; j >= 0 && j >= index - 4; j--) {
    if (EXTEND_WORDS.has(words[j])) return true
    if (TOTAL_PREPOSITIONS.has(words[j])) return false
  }
  return false
}

// True when the quote asks to add amount to the ceiling, false when it sets the ceiling to amount.
function relativeQuote(quote, amount) {
  const words = quoteWords(quote)
  return words.some((word, index) => {
    if (!/^\d/.test(word) || Number(word.replace(',', '.')) !== amount) return false
    if (MORE_WORDS.has(words[index + 1]) || MORE_WORDS.has(words[index + 2]) || ANOTHER_WORDS.has(words[index - 1])) return true
    return extendsBefore(words, index)
  })
}

// Widens the ceilings of the open run without closing it (issue 253): the new
// values are totals since the run started, and the hours and dollars already
// spent keep counting. A null usd is unlimited and removes the dollar ceiling.
// The quote is verified with the same verifyQuote as start; no new plan
// approval is needed, the owner's own words are the authorization. Every
// change is appended to run.ceilingChanges with its old and new values. A relative
// quote (R20) adds the amount to the current ceiling; a null usd stays unlimited. One
// owner message widens each ceiling once, whatever amount is passed again (R21):
// already-changed keys are dropped and named in `dropped` with the `quoteTime` that applied them, and if none remain
// the result is { ok: true, unchanged: true, run }.

// The ceilings a recorded change set: the amounts it asked for, or, for a change written before `asked` was kept, the
// ceilings it moved.
function askedKeys(change) {
  if (change.asked) return Object.keys(change.asked)
  return ['hours', 'usd'].filter((key) => (change.from || {})[key] !== (change.to || {})[key])
}

function extend(mainRoot, { hours, usd, quote, session } = {}, { configDir, now = Date.now(), env } = {}) {
  if (hours === undefined && usd === undefined) throw new Error('extend needs --hours or --usd')
  if (hours !== undefined && !isPositive(hours)) throw new Error(`invalid ceiling: ${hours}`)
  if (usd !== undefined && usd !== null && !isPositive(usd)) throw new Error(`invalid ceiling: ${usd}`)
  const sel = selectRun(mainRoot, { session })
  if (!sel.ok) return sel.code === 'no-run' ? { ok: false, reason: sel.message } : { ok: false, reason: sel.message, code: sel.code }
  const verified = verifyQuote(session, quote, { configDir, all: true, env })
  if (!verified.ok) return { ok: false, reason: verified.reason }
  const { run, paths } = sel.item
  if (!Array.isArray(run.ceilingChanges)) run.ceilingChanges = []
  const asked = {}
  if (hours !== undefined) asked.hours = hours
  if (usd !== undefined) asked.usd = usd
  // The most recent owner message with the quote, applied once per ceiling (R21): a retry, or a reread on a resume,
  // drops any ceiling already changed by that message; a later message with the same words widens once more. A message
  // from before the run started still counts: the spec, and its exam, read the owner's words wherever they are in the session.
  const quoteTime = verified.times
    .reduce((latest, time) => (!latest || Date.parse(time) >= Date.parse(latest) ? time : latest), undefined)
  if (quoteTime === undefined) return { ok: true, unchanged: true, run }
  const seenKeys = new Set(run.ceilingChanges.filter((c) => c.quoteTime === quoteTime).flatMap(askedKeys))
  const dropped = Object.keys(asked).filter((key) => seenKeys.has(key))
  if (seenKeys.has('hours')) { hours = undefined; delete asked.hours }
  if (seenKeys.has('usd')) { usd = undefined; delete asked.usd }
  if (Object.keys(asked).length === 0) return { ok: true, unchanged: true, run, dropped, quoteTime }
  const from = { hours: run.ceilings.hours, usd: run.ceilings.usd }
  const addsHours = hours !== undefined && relativeQuote(quote, hours)
  const addsUsd = usd !== undefined && usd !== null && relativeQuote(quote, usd)
  const to = {
    hours: hours === undefined ? from.hours : addsHours ? from.hours + hours : hours,
    usd: usd === undefined ? from.usd : !addsUsd ? usd : from.usd === null ? null : from.usd + usd,
  }
  const source = run.ceilings.source || {}
  run.ceilings = {
    hours: to.hours,
    usd: to.usd,
    source: {
      hours: hours !== undefined ? 'owner' : (source.hours || 'default'),
      usd: usd !== undefined ? 'owner' : (source.usd || 'default'),
    },
  }
  run.ceilingChanges.push({ at: new Date(now).toISOString(), quote, quoteTime, asked, from, to })
  resumeAfterWait(run, now)
  writeJsonFile(paths.runFile, run)
  return { ok: true, run, from, to, ...(dropped.length ? { dropped, quoteTime } : {}) }
}

const round2 = (x) => Math.round(x * 100) / 100

// A run counts as idle when neither its diary nor its state has changed for this long:
// the Lead is probably waiting on something that will never wake it (GitHub issue #31).
const IDLE_MS = 30 * 60 * 1000

function lastActivity(run, paths) {
  let latest = Date.parse(run.started)
  for (const file of [paths.diary, paths.runFile]) {
    try {
      latest = Math.max(latest, fs.statSync(file).mtimeMs)
    } catch {
      // A missing file is no activity, not an error.
    }
  }
  return latest
}

// The mark of life (spec 056 R2, issue #357): each session of a run writes a beat every AWAKE_BEAT_MS (the mod's
// timer). A gap of more than AWAKE_GAP_MS between two beats is a suspension of the machine, and its
// interval is kept in awake.json so that pausedMsOf discounts it from the hours of the run. A beat is not activity.
const AWAKE_BEAT_MS = 60 * 1000
const AWAKE_GAP_MS = 10 * 60 * 1000
// Between two marks of work, more than ten minutes of silence of the Lead are tolerated (#394).
// A long stretch with no activity, even in the middle of a swarm, is still a pause (#357).
const WORK_GAP_MS = 60 * 60 * 1000

function workedGaps(mainRoot, run, dataDir, last, now) {
  const sessions = runSessions(run)
  const marks = []
  function credit(time) {
    if (Number.isFinite(time) && time > last && time < now) marks.push(time)
  }
  for (const entry of readAllEntries(dataDir, { since: last })) {
    if (sessions.has(entry.session) && (isLaunch(entry) || entry.kind === 'result')) credit(entry.time)
  }

  // A close can remove the tree while it is read. Links are not followed, and a delegate's bookkeeping is not swarm
  // activity: the delegate log above covers it.
  function entries(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  }
  function visit(dir) {
    for (const entry of entries(dir)) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (entry.isFile()) {
        try { credit(fs.statSync(file).mtimeMs) } catch { /* the file is already gone */ }
      }
    }
  }
  const root = path.join(aetherDir(mainRoot), 'runs')
  for (const dir of entries(root)) {
    if (!dir.isDirectory()) continue
    const location = path.join(root, dir.name)
    try {
      if (isDelegateRunGraph(JSON.parse(fs.readFileSync(path.join(location, 'graph.json'), 'utf8')))) continue
    } catch (error) {
      if (error.code !== 'ENOENT') continue
    }
    let session = null
    try {
      session = JSON.parse(fs.readFileSync(path.join(location, 'state.json'), 'utf8')).session
    } catch (error) {
      if (error.code !== 'ENOENT') continue
    }
    if (!session || sessions.has(session)) visit(location)
  }
  if (!marks.length) return [[last, now]]
  const gaps = []
  let previous = last
  for (const mark of marks.sort((a, b) => a - b)) {
    if (mark - previous > WORK_GAP_MS) gaps.push([previous, mark])
    previous = mark
  }
  if (now - previous > AWAKE_GAP_MS) gaps.push([previous, now])
  return gaps
}

function awakeFileOf(paths) {
  return path.join(paths.dir, 'awake.json')
}

// Reads awake.json as { last, gaps, staleSince? }; a missing or broken file is null.
function readAwake(paths) {
  try {
    const awake = JSON.parse(fs.readFileSync(awakeFileOf(paths), 'utf8'))
    if (!Number.isFinite(awake.last) || !Array.isArray(awake.gaps)) return null
    const result = {
      last: awake.last,
      gaps: awake.gaps.filter((gap) => Array.isArray(gap) && gap.length === 2 && gap.every(Number.isFinite)),
    }
    if (Number.isFinite(awake.staleSince)) result.staleSince = awake.staleSince
    return result
  } catch {
    return null
  }
}

// The suspensions of a run as read at `now` (spec 056 R2, issue #357): the closed gaps in awake.json, plus
// a provisional [last, now] while `staleSince` is within 2 * AWAKE_BEAT_MS of first being noticed after waking.
// Without the repository the provisional gap cannot be checked for swarm work, so its time stays counted.
function awakeGapsAt(paths, { now, mainRoot, run, dataDir }) {
  const awake = readAwake(paths)
  if (!awake) return []
  const gaps = awake.gaps.slice()
  if (
    mainRoot &&
    now - awake.last > AWAKE_GAP_MS &&
    Number.isFinite(awake.staleSince) &&
    awake.staleSince > awake.last &&
    now >= awake.staleSince &&
    now - awake.staleSince <= 2 * AWAKE_BEAT_MS
  ) {
    gaps.push(...workedGaps(mainRoot, run, dataDir, awake.last, now))
  }
  return gaps
}

// Marks the first moment an owner check sees a beat older than AWAKE_GAP_MS, once per stale stretch,
// so the grace window (2 * AWAKE_BEAT_MS) covers waking before the mod beats without closing a gap.
function noteStaleAwake(paths, now) {
  const awake = readAwake(paths)
  if (!awake || now - awake.last <= AWAKE_GAP_MS) return
  if (Number.isFinite(awake.staleSince) && awake.staleSince > awake.last) return
  awake.staleSince = now
  writeJsonFile(awakeFileOf(paths), awake)
}

// Records a beat of `session` for its open run (R2). The first beat writes { last, gaps: [] }; a beat more than
// AWAKE_GAP_MS after the last one also records the gap [last, now], even when the last beat came from an earlier
// session of the run (the closed time between sessions is discounted too, plan question 8a).
function recordBeat(mainRoot, session, now, { dataDir, env } = {}) {
  const own = openRuns(mainRoot).find((item) => item.run.session === session)
  if (!own) return { beat: false }
  const { run, paths } = own
  const awake = readAwake(paths) || { last: now, gaps: [] }
  if (now - awake.last > AWAKE_GAP_MS) awake.gaps.push(...workedGaps(mainRoot, run, resolveDataDir(dataDir, env), awake.last, now))
  awake.last = now
  delete awake.staleSince
  writeJsonFile(awakeFileOf(paths), awake)
  return { beat: true, run: run.id }
}

// When a pause ends (R31): at `resumed`, the moment the run really resumed, not at resumeAt. A pause
// written with `resumed: null` has not resumed yet and counts to now, or to the close of a run that has
// ended (finding 4, review 2). A pause with no `resumed` key was written before the key existed and keeps
// its old end, resumeAt.
function pauseEndMs(pause, now, endedMs = NaN) {
  if (pause.resumed === undefined) return Math.min(Date.parse(pause.resumeAt), now)
  if (pause.resumed === null) return Number.isFinite(endedMs) ? endedMs : now
  return Date.parse(pause.resumed)
}

// The paused time of a run: its quota pauses and the suspensions in `gaps` (R2), each moment counted once.
function pausedMsOf(run, now, gaps = []) {
  const intervals = []
  const endedMs = run.ended ? Date.parse(run.ended) : NaN
  for (const pause of run.quotaPauses || []) {
    if (!pause || typeof pause !== 'object') continue
    const started = Date.parse(pause.started)
    const until = Math.min(pauseEndMs(pause, now, endedMs), now)
    if (!Number.isFinite(started) || !Number.isFinite(until) || started > now) continue
    intervals.push([started, Math.max(started, until)])
  }
  // A suspension that began before the run started counts only from its start (review 2 finding 17).
  const started = Date.parse(run.started)
  for (const [from, to] of gaps) {
    const start = Math.max(from, started)
    if (start > now) continue
    intervals.push([start, Math.max(start, Math.min(to, now))])
  }
  return mergeWindows(intervals).reduce((sum, [start, end]) => sum + (end - start), 0)
}

function lastPauseOf(run) {
  return Array.isArray(run.quotaPauses) && run.quotaPauses.length ? run.quotaPauses[run.quotaPauses.length - 1] : null
}

// The run's first command after the wait of its last pause ends that pause (R31): the wait is over
// once resumeAt has passed. `by` is 'command' for that, 'owner' for the owner's own resume (brakeSettings tells them
// apart). Returns true when it ended a pause.
function resumeAfterWait(run, now, by = 'command') {
  const last = lastPauseOf(run)
  if (!last || last.resumed !== null || Date.parse(last.resumeAt) > now) return false
  last.resumed = new Date(now).toISOString()
  last.resumedBy = by
  return true
}

// A continuation ends the pause only once its resumeAt has passed, so the clock and the gate agree (R31). A pause a
// command already ended keeps its time and becomes the owner's resume.
function resumeByOwner(run, iso) {
  const last = lastPauseOf(run)
  if (last && last.resumedBy === 'command') {
    last.resumedBy = 'owner'
    return true
  }
  return resumeAfterWait(run, Date.parse(iso), 'owner')
}

function mergeWindows(intervals) {
  if (intervals.length === 0) return []
  const sorted = [...intervals].sort((a, b) => a[0] - b[0])
  const merged = [sorted[0].slice()]
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1]
    const curr = sorted[i]
    if (curr[0] <= last[1]) {
      last[1] = Math.max(last[1], curr[1])
    } else {
      merged.push(curr.slice())
    }
  }
  return merged
}

// Timestamp in ms of a runs.jsonl record, or NaN when no known time field is valid.
function recordTime(record) {
  for (const key of ['finalizedAt', 'sweptAt', 'at', 'timestamp', 'ts']) {
    if (record[key] !== undefined && record[key] !== null) {
      const t = typeof record[key] === 'number' ? record[key] : Date.parse(record[key])
      if (Number.isFinite(t)) return t
    }
  }
  return NaN
}

// The runs.jsonl directories for a caller that holds `dataDir` in `env`: the default data directory of that
// environment also reads its shared directory, where finalize writes by default (#384); another one reads its own
// installs only.
function recordDirs(dataDir, env) {
  const explicit = dataDir && path.resolve(dataDir) !== path.resolve(runDataDir(env)) ? dataDir : null
  return sharedReadDirs(env, explicit)
}

// The records of every runs.jsonl of those directories. A file that exists and cannot be read makes the read
// incomplete; a line that is not a JSON object is skipped.
function readRunRecords(dataDir, env) {
  const records = []
  let complete = true
  for (const install of recordDirs(dataDir, env)) {
    let text
    try {
      text = fs.readFileSync(path.join(install, 'runs.jsonl'), 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') complete = false
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line)
        if (isObject(record)) records.push(record)
      } catch {
        // A line that is not JSON is skipped.
      }
    }
  }
  return { records, complete }
}

// Swarm runs of `mainRoot` whose latest record in runs.jsonl (by record time across all install
// files) is `abandoned` and whose run folder shows no activity after `sweptAt` (other than
// `saved.json`), mapped to their `sweptAt` timestamp in ms (or NaN when absent/invalid).
function abandonedRuns(mainRoot, dataDir = null, env = process.env) {
  return abandonedAmong(mainRoot, readRunRecords(dataDir, env).records)
}

function abandonedAmong(mainRoot, records) {
  const latest = new Map()
  for (const record of records) {
    if (!isRunId(record.runId)) continue
    if (record.repo && record.repo !== mainRoot) continue
    const time = recordTime(record)
    const prev = latest.get(record.runId)
    // Identical finite timestamps let the record read later win (`time >= prev.time`); a record with no readable time
    // never displaces one with a finite timestamp. Neither case is produced by real writers today.
    const newer = !prev || (Number.isFinite(time) ? (!Number.isFinite(prev.time) || time >= prev.time) : !Number.isFinite(prev.time))
    if (newer) latest.set(record.runId, { status: record.status, time, sweptAt: Date.parse(record.sweptAt) })
  }
  const abandoned = new Map()
  for (const [id, entry] of latest) {
    if (entry.status !== 'abandoned') continue
    if (Number.isFinite(entry.sweptAt) && latestRunFileMtime(runDir(mainRoot, id)) > entry.sweptAt) continue
    abandoned.set(id, entry.sweptAt)
  }
  return abandoned
}

// Latest mtimeMs of files inside `dir`, skipping symlinks and `saved.json` (which an earlier
// quota-brake may have written after abandonment). Returns -Infinity when none can be read.
function latestRunFileMtime(dir, isRoot = true) {
  let latest = -Infinity
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return latest
  }
  for (const entry of entries) {
    if (isRoot && entry.name === 'saved.json') continue
    const full = path.join(dir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      continue
    }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) latest = Math.max(latest, latestRunFileMtime(full, false))
    else if (stat.isFile()) latest = Math.max(latest, stat.mtimeMs)
  }
  return latest
}

// End of an abandoned swarm run's window: its last recorded activity in `dir` when it falls
// between `start` and `sweptAt` (or `sweptAt` is absent), capped at `sweptAt`, and never "now".
function abandonedEnd(dir, start, sweptAt) {
  const activity = latestRunFileMtime(dir)
  if (Number.isFinite(activity) && activity >= start && (!Number.isFinite(sweptAt) || activity <= sweptAt)) {
    return activity
  }
  if (Number.isFinite(sweptAt) && sweptAt >= start) return sweptAt
  return start
}

// End of a delegate attempt's one-unit run without result.json: the `result` time in the delegate log.
// Finished attempts carry `branch`/`worktree` on `result`; failed/timed-out attempts lack them and are
// matched via `graph.json` (delegate marker) + `briefs/task-1.md` (exact) or `[launchTime, resultTime]`.
// Returns null when the run is not a delegate run or the attempt is still in flight.
function delegateAttemptEnd(dir, id, start, windows, dataDir, briefCache = new Map()) {
  let graph
  try {
    graph = JSON.parse(fs.readFileSync(path.join(dir, 'graph.json'), 'utf8'))
  } catch {
    return null
  }
  if (!isDelegateRunGraph(graph)) return null

  if (windows.byRunId.has(id)) {
    const end = windows.byRunId.get(id)
    return end >= start ? end : start
  }

  const unlinked = windows.attempts.filter((a) => a.runId === null)
  let briefText = null
  try {
    briefText = fs.readFileSync(path.join(dir, 'briefs', 'task-1.md'), 'utf8')
  } catch {
    // Brief may be absent; fall back to launch..result window matching below.
  }
  if (briefText !== null) {
    const cachedBrief = (a) => {
      const key = `${a.session ?? ''}\0${a.task}\0${a.attempt}`
      if (briefCache.has(key)) return briefCache.get(key)
      const text = attemptBriefText(dataDir, a.session, a.task, a.attempt)
      briefCache.set(key, text)
      return text
    }
    const briefMatches = unlinked.filter((a) => cachedBrief(a) === briefText)
    if (briefMatches.length > 0) {
      const narrowed = briefMatches.length === 1
        ? briefMatches
        : briefMatches.filter((a) => a.launchTime <= start && (a.resultTime === null || start <= a.resultTime))
      if (narrowed.length === 1) {
        const hit = narrowed[0]
        if (hit.resultTime === null) return null
        return hit.resultTime >= start ? hit.resultTime : start
      }
      return null
    }
  }

  const windowMatches = unlinked.filter((a) => a.launchTime <= start && (a.resultTime === null || start <= a.resultTime))
  if (windowMatches.length === 1 && windowMatches[0].resultTime !== null) {
    const end = windowMatches[0].resultTime
    return end >= start ? end : start
  }
  return null
}

// The swarm runs of this repository that belong to the open run: compiled at or after the run started and before it
// ended (issue 191). Each one's figure is the lanes total of aether-report --run, read now from the usage meter and the
// lane logs, or from its record in runs.jsonl once it is finalized; the larger reading counts when both exist. A run
// with no readable figure is named in `unreadable` and counts as 0. Overlapping windows deduplicate native requests
// (issue 252); a run the union cannot place keeps its standalone figure. `incomplete` says a runs.jsonl of `env` could
// not be read.
function swarmSpend(mainRoot, run, { dataDir, now, env }) {
  const from = Date.parse(run.started)
  const until = run.ended ? Date.parse(run.ended) : Infinity
  const inWindow = (start) => Number.isFinite(start) && start >= from && start < until
  const sessions = runSessions(run)
  const unattributedBefore = typeof run.unattributedBefore === 'string' ? Date.parse(run.unattributedBefore) : NaN
  const matchesSession = (launchSession, startedAt = NaN) =>
    !run.session ||
    !launchSession ||
    sessions.has(launchSession) ||
    (Number.isFinite(unattributedBefore) && Number.isFinite(startedAt) && startedAt <= unattributedBefore)
  const { records, complete: recordsComplete } = readRunRecords(dataDir, env)
  const abandoned = abandonedAmong(mainRoot, records)
  const delegateWindows = delegateAttemptWindows(dataDir)
  const briefCache = new Map()
  const runsInfo = new Map()
  const failed = new Set()
  const keep = (id, rep, launchSession = null) => {
    let totalUsd = rep && rep.lanes && rep.lanes.totals && rep.lanes.totals.run && rep.lanes.totals.run.totalUsd
    if (typeof totalUsd !== 'number' || !Number.isFinite(totalUsd)) return
    const lanesUsd = rep.lanes.totals.run.lanesUsd || 0
    // A window match is a clue for a human. Never charge another session's
    // native requests to the owner's ceiling just because it ran concurrently.
    const inferred = rep.usage?.inferred === true
    if (inferred) totalUsd = lanesUsd
    const prev = runsInfo.get(id)
    if (!prev || (prev.inferred && !inferred) || (prev.inferred === inferred && totalUsd >= prev.totalUsd)) {
      const start = Date.parse(rep.speed && rep.speed.run && rep.speed.run.start)
      const end = Date.parse(rep.speed && rep.speed.run && rep.speed.run.end)
      const session = launchSession || (rep.usage && rep.usage.session) || null
      runsInfo.set(id, { id, totalUsd, lanesUsd, start, end, session, inferred })
    }
  }
  let ids = []
  try {
    ids = fs.readdirSync(path.join(aetherDir(mainRoot), 'runs')).filter(isRunId)
  } catch {
    // No swarm run has been compiled in this repository yet.
  }
  for (const id of ids) {
    const dir = runDir(mainRoot, id)
    if (!fs.existsSync(path.join(dir, 'graph.json'))) continue
    let launchSession = null
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
      if (state && typeof state.session === 'string' && state.session) launchSession = state.session
    } catch {
      // Missing or unreadable state.json: treated as no launching session recorded (R8).
    }
    if (run.session && launchSession && !sessions.has(launchSession) && !Number.isFinite(unattributedBefore)) continue
    let start
    try {
      start = runStartOf(dir)
    } catch {
      failed.add(id)
      continue
    }
    if (!inWindow(start) || !matchesSession(launchSession, start)) continue
    let reportNow = now
    if (!fs.existsSync(path.join(dir, 'result.json'))) {
      if (abandoned.has(id)) {
        reportNow = abandonedEnd(dir, start, abandoned.get(id))
      } else {
        const delegateEnd = delegateAttemptEnd(dir, id, start, delegateWindows, dataDir, briefCache)
        if (delegateEnd !== null) reportNow = delegateEnd
      }
    }
    try {
      let rep
      if (launchSession) {
        try {
          rep = reportRun(mainRoot, id, { tests: false, dataDir, now: reportNow, session: launchSession, env })
        } catch (err) {
          if (err && typeof err.message === 'string' && err.message.startsWith('usage session ')) {
            rep = reportRun(mainRoot, id, { tests: false, dataDir, now: reportNow, env })
          } else {
            throw err
          }
        }
      } else {
        rep = reportRun(mainRoot, id, { tests: false, dataDir, now: reportNow, env })
      }
      keep(id, rep, launchSession)
    } catch {
      failed.add(id)
    }
  }
  for (const record of records) {
    if (record.status !== 'finalized' || record.repo !== mainRoot || !isRunId(record.runId)) continue
    // The session that launched the swarm (spec 041 C4): record.launchSession when the record keeps it apart from
    // the report's session (spec 054 R33), else the record's session.
    const launchSession =
      typeof record.launchSession === 'string' && record.launchSession ? record.launchSession
        : typeof record.session === 'string' && record.session ? record.session : null
    const report = record.report || {}
    const recordStart = Date.parse(report.speed && report.speed.run && report.speed.run.start)
    if (!inWindow(recordStart)) {
      // A record with no finite start cannot be placed by its window; it counts only
      // when a finite finalizedAt places it inside the run, so the deduplication below
      // can fall back to its standalone figure. A record with neither time could be any
      // old run of this repository, and is left out.
      if (Number.isFinite(recordStart)) continue
      const finalizedAt = Date.parse(record.finalizedAt)
      if (!inWindow(finalizedAt)) continue
      if (!matchesSession(launchSession, finalizedAt)) continue
    } else if (!matchesSession(launchSession, recordStart)) {
      continue
    }
    keep(record.runId, report, launchSession)
  }

  // `estimated` holds the runs named in `unreadable` when reading usage or prices
  // fails below; runs that keep a standalone figure are not named there.
  const estimated = new Set()
  let totalUsd = 0
  if (runsInfo.size === 1) {
    totalUsd = [...runsInfo.values()][0].totalUsd
  } else if (runsInfo.size > 1) {
    // Lanes count once per run; each native request counts once over the union of the
    // runs' windows (issue 252). readUsage and loadPrices throw on unreadable files, and
    // status must never throw: on failure every run keeps its standalone figure (spendSplitOf
    // counts those with the issue-191 rule when totalUsd is null) and every run is named.
    try {
      let totalLanesUsd = 0
      for (const info of runsInfo.values()) totalLanesUsd += info.lanesUsd

      const minStart = Math.min(...[...runsInfo.values()].map((r) => r.start).filter(Number.isFinite))
      let nativeUsd = 0
      if (Number.isFinite(minStart)) {
        const sessions = readUsage(dataDir, { since: minStart })
        const prices = loadPrices()
        const sessionIds = new Set()
        for (const info of runsInfo.values()) if (info.session) sessionIds.add(info.session)
        if (sessionIds.size === 0 && run.session) sessionIds.add(run.session)

        const covered = new Set()
        for (const sessionId of sessionIds) {
          const usage = sessions.get(sessionId)
          const sessionRuns = [...runsInfo.values()].filter((r) => !r.inferred && (r.session === sessionId || (!r.session && sessionId === run.session)))
          for (const r of sessionRuns) covered.add(r.id)
          if (usage && Array.isArray(usage.entries)) {
            const sessionWindows = sessionRuns
              .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end))
              .map((r) => [r.start, r.end])
            const merged = mergeWindows(sessionWindows)
            for (const entry of usage.entries) {
              if (merged.some(([s, e]) => entry.t >= s && entry.t <= e)) {
                const usd = priceEntry(entry, prices)
                if (usd !== null) nativeUsd += usd
              }
            }
            // A run without a finite start and end has no window to place its native
            // requests in, so the union would lose them: fall back to its standalone
            // native figure.
            for (const r of sessionRuns) {
              if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) nativeUsd += Math.max(0, r.totalUsd - r.lanesUsd)
            }
          } else {
            // The session's usage cannot be read, so each run's native figure is its own
            // reading and adding them would count shared requests once per run. Group the
            // runs by overlapping windows and count each group's native spend once, as the
            // largest of its figures; a run with no finite window stands on its own figure.
            const windowed = sessionRuns
              .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end))
              .sort((a, b) => a.start - b.start)
            const groups = []
            for (const r of windowed) {
              const last = groups[groups.length - 1]
              if (last && r.start <= last.end) {
                last.runs.push(r)
                last.end = Math.max(last.end, r.end)
              } else {
                groups.push({ runs: [r], end: r.end })
              }
            }
            for (const r of sessionRuns) {
              if (!Number.isFinite(r.start) || !Number.isFinite(r.end)) groups.push({ runs: [r], end: Infinity })
            }
            for (const group of groups) {
              nativeUsd += Math.max(0, ...group.runs.map((r) => r.totalUsd - r.lanesUsd))
            }
          }
        }
        // A run no iterated session admitted (no session while another run has
        // one, or a session matching none) keeps its standalone native figure.
        for (const info of runsInfo.values()) {
          if (!covered.has(info.id)) nativeUsd += Math.max(0, info.totalUsd - info.lanesUsd)
        }
      } else {
        // No run has a finite start, so no window can place any native request:
        // every run keeps its standalone native figure.
        for (const info of runsInfo.values()) nativeUsd += Math.max(0, info.totalUsd - info.lanesUsd)
      }
      totalUsd = totalLanesUsd + nativeUsd
    } catch {
      totalUsd = null
      for (const id of runsInfo.keys()) estimated.add(id)
    }
  }

  const unreadable = [...failed].filter((id) => !runsInfo.has(id))
  return {
    runs: [...runsInfo.keys()].sort().map((id) => ({ run: id, usd: round2(runsInfo.get(id).totalUsd) })),
    unreadable: [...new Set([...unreadable, ...estimated])].sort(),
    totalUsd,
    // Deduplicate only the session whose native requests the swarm actually
    // counts. An inferred figure contains lanes alone, even on a handover.
    windows: [...runsInfo.values()].filter((r) => !r.inferred && Number.isFinite(r.start) && Number.isFinite(r.end))
      .map((r) => ({ session: r.session, start: r.start, end: r.end })),
    incomplete: !recordsComplete || [...runsInfo.values()].some((info) => info.inferred),
  }
}

// The recorded spend entries that hold a figure. Another one, from a file edited by hand, would turn the total into
// NaN and lift the dollar ceiling, so it is left out and makes the figure incomplete.
function spendEntries(run) {
  return run.spend.filter((entry) => isObject(entry) && Number.isFinite(entry.usd) && entry.usd >= 0)
}

// The spend of the open run in USD, split (R32): the seats, which are each recorded figure except that a swarm run's
// own figure is read here and the larger of it and its recorded figure counts once (issue 191), and the Lead, which is
// the larger of its measured figure and any recorded under the `lead` source, so it is never counted twice. Overlapping
// swarm runs deduplicate native requests (issue 252).
function spendSplitOf(entries, swarms, dedupedSwarmUsd, leadMeasuredUsd) {
  const counted = new Map(swarms.runs.map((entry) => [entry.run, entry.usd]))
  let seats = 0
  for (const entry of entries) if (entry.source !== LEAD_SOURCE && !counted.has(entry.source)) seats += entry.usd
  if (dedupedSwarmUsd === null || counted.size <= 1) {
    for (const [id, usd] of counted) {
      const recorded = entries.filter((entry) => entry.source === id).map((entry) => entry.usd)
      seats += Math.max(usd, ...recorded)
    }
  } else {
    seats += dedupedSwarmUsd
    for (const [id, usd] of counted) {
      const recorded = entries.filter((entry) => entry.source === id).map((entry) => entry.usd)
      const maxRecorded = Math.max(0, ...recorded)
      if (maxRecorded > usd) {
        seats += maxRecorded - usd
      }
    }
  }
  const recordedLead = entries.filter((entry) => entry.source === LEAD_SOURCE).map((entry) => entry.usd)
  const lead = Math.max(0, leadMeasuredUsd, ...recordedLead)
  return { seats: round2(seats), lead: round2(lead), spent: round2(seats + lead) }
}

// Give every session only the intervals during which it held the run, even
// when the first session resumes it later. Older runs lack handover times,
// so their earlier sessions retain the legacy interval and an uncertainty flag.
function leadWindows(run, from, end) {
  const previous = Array.isArray(run.previousSessions) ? run.previousSessions : []
  const records = Array.isArray(run.handovers) ? run.handovers : []
  // Handovers were first stored in 1.1.2. Treat a legacy prefix as
  // unpartitioned and keep later intervals exact.
  const offset = previous.length - records.length
  const times = records.map((entry) => Date.parse(entry?.at))
  const valid = offset >= 0 && times.every((time, index) =>
    Number.isFinite(time) && time >= (index ? times[index - 1] : from) &&
    records[index]?.session === previous[index + offset])
  if (!valid) return { windows: [...runSessions(run)].map((session) => ({ session, from, to: end })), incomplete: true }
  const windows = []
  let start = from
  for (let i = 0; i < records.length && start <= end; i++) {
    const at = times[i]
    windows.push({ session: records[i].session, from: start, to: Math.min(at, end) })
    start = at + 1
  }
  if (run.session && start <= end) windows.push({ session: run.session, from: start, to: end })
  // Only the first measured interval could already include this legacy
  // prefix. Returning to a legacy session later leaves that prefix uncovered.
  for (const session of new Set(previous.slice(0, offset))) {
    if (session && session !== windows[0]?.session) windows.push({ session, from, to: Math.min(times[0] ?? end, end) })
  }
  return { windows, incomplete: offset > 0 || !run.session || Boolean(run.unattributedBefore) }
}

// The Lead's measured spend of the run (R32): the list-price figure of the requests the Lead made in the run's
// sessions (current and previous) from the start of the run to its end, or to now while it is open, outside the
// windows of the swarm runs (their figures already hold the requests of their windows). A previous session counts up
// to its handover only. No session, no figure. A reading that fails or has a gap makes the figure incomplete and never
// throws, so status, the gates and the close keep working.
function leadMeasured(run, dataDir, now, swarmWindows) {
  const from = Math.max(Date.parse(run.started), Date.parse(run.unattributedBefore) || 0)
  const end = run.ended ? Date.parse(run.ended) : now
  let usd = 0
  let { windows, incomplete } = leadWindows(run, from, end)
  for (const { session, from: start, to } of windows) {
    if (to < start) continue
    try {
      const covered = swarmWindows.filter((w) => !w.session || w.session === session).map((w) => [w.start, w.end])
      const reading = leadSpendReading(dataDir, session, { from: start, to, covered })
      usd += reading.usd
      if (!reading.complete) incomplete = true
    } catch {
      incomplete = true
    }
  }
  return { usd, incomplete }
}

// The split of the spend of the run at `now` (see spendSplitOf), with the swarm runs it counted. `incomplete` says the
// figure is not exact: some record could not be read, holds no price or could not be deduplicated.
function spendOfRun(run, now, { mainRoot = null, dataDir, env = process.env }) {
  const swarmData = mainRoot
    ? swarmSpend(mainRoot, run, { dataDir, now, env })
    : { runs: [], unreadable: [], totalUsd: 0, windows: [], incomplete: false }
  const swarms = { runs: swarmData.runs, unreadable: swarmData.unreadable }
  const lead = leadMeasured(run, dataDir, now, swarmData.windows)
  const entries = spendEntries(run)
  const incomplete = swarmData.incomplete || swarms.unreadable.length > 0 || lead.incomplete || entries.length < run.spend.length
  return { swarms, incomplete, ...spendSplitOf(entries, swarms, swarmData.totalUsd, lead.usd) }
}

// `split` is a figure of spendOfRun already computed for the same moment (the close computes it once).
function statusOfRun(run, paths, now, { mainRoot = null, dataDir, env = process.env, split = null } = {}) {
  ensureBrakeFields(run)
  const data = resolveDataDir(dataDir, env)
  const pausedMs = pausedMsOf(run, now, awakeGapsAt(paths, { now, mainRoot, run, dataDir: data }))
  const elapsed = round2((now - Date.parse(run.started) - pausedMs) / 3600000)
  const paused = round2(pausedMs / 3600000)
  const { swarms, spent, incomplete } = split || spendOfRun(run, now, { mainRoot, dataDir: data, env })
  const idleMinutes = Math.max(0, Math.floor((now - lastActivity(run, paths)) / 60000))
  const quotaPaused = !run.brakeOff && run.quotaPauses.some((pause) => Date.parse(pause.resumeAt) > now)
  let stop = null
  if (quotaPaused) stop = 'quota'
  else if (elapsed >= run.ceilings.hours) stop = 'time'
  // A null dollar ceiling is unlimited: the run never stops for cost.
  else if (run.ceilings.usd !== null && spent >= run.ceilings.usd) stop = 'cost'
  const lastPause = run.quotaPauses.length ? run.quotaPauses[run.quotaPauses.length - 1] : null
  return {
    open: true,
    id: run.id,
    diary: paths.diary,
    session: run.session,
    started: run.started,
    hours: { elapsed, ceiling: run.ceilings.hours, paused },
    usd: { spent, ceiling: run.ceilings.usd, ...(incomplete ? { incomplete: true } : {}) },
    swarms,
    idleMinutes,
    idle: now - lastActivity(run, paths) >= IDLE_MS,
    stop,
    quota: {
      paused: stop === 'quota',
      brakeOff: Boolean(run.brakeOff),
      resetsAt: lastPause ? lastPause.resetsAt : null,
      resumeAt: lastPause ? lastPause.resumeAt : null,
      percentUsed: lastPause ? lastPause.percentUsed : null,
    },
  }
}

// The status of a run. With `settle` it ends the pause whose resumeAt has passed and writes run.json (the run's own
// command does that); without it, it only reads, so a reader such as the progress line never ends a pause.
function readStatus(mainRoot, { now = Date.now(), dataDir, session = null, id = null, env = process.env } = {}, { settle }) {
  const sel = selectRun(mainRoot, { session, id })
  if (sel.ok) {
    const ownRun = id === null || id === undefined || (session && sel.item.run.session === session)
    if (settle && ownRun && resumeAfterWait(sel.item.run, now)) writeJsonFile(sel.item.paths.runFile, sel.item.run)
    if (settle && session && sel.item.run.session === session) noteStaleAwake(sel.item.paths, now)
    return statusOfRun(sel.item.run, sel.item.paths, now, { mainRoot, dataDir, env })
  }
  if (sel.code === 'no-run' || sel.code === 'not-open') return { open: false }
  if (sel.code === 'unknown-id') throw new Error(sel.message)
  if (sel.code === 'foreign' && sel.item) {
    return { ...statusOfRun(sel.item.run, sel.item.paths, now, { mainRoot, dataDir, env }), foreign: true }
  }
  return { open: true, selected: false, code: sel.code, runs: sel.runs, message: sel.message }
}

function status(mainRoot, opts = {}) {
  return readStatus(mainRoot, opts, { settle: true })
}

// The same status as status(), read only: it writes nothing and ends no pause.
function statusPeek(mainRoot, opts = {}) {
  return readStatus(mainRoot, opts, { settle: false })
}

function launchRefusal(cwd, { session = null, dataDir, now = Date.now(), env = process.env } = {}) {
  const resolvedDataDir = resolveDataDir(dataDir, env)
  if (!isAetherSession(resolvedDataDir, session)) return null
  let mainRoot
  try {
    mainRoot = repoPaths(cwd).mainRoot
  } catch (error) {
    if (isRepository(cwd)) throw error
    return null
  }
  // An unreadable run state refuses the launch instead of throwing into the
  // caller (plan-compile has no catch): the run cannot be honored, and its
  // state names the broken file.
  let st
  let others
  try {
    const sel = selectRun(mainRoot, { session })
    if (!sel.ok) return null
    if (resumeAfterWait(sel.item.run, now)) writeJsonFile(sel.item.paths.runFile, sel.item.run)
    if (session && sel.item.run.session === session) noteStaleAwake(sel.item.paths, now)
    st = statusOfRun(sel.item.run, sel.item.paths, now, { mainRoot, dataDir: resolvedDataDir, env })
    if (!st.open || !st.stop) return null
    others = st.stop === 'quota' ? runsFor(mainRoot, session).others : null
  } catch (error) {
    const match = typeof error.message === 'string' && error.message.match(/(auto-[0-9]{8}-[0-9]{6}-[0-9a-f]+)[/\\]run\.json/)
    const badId = match ? match[1] : '<id>'
    return { stop: 'unreadable', id: null, message: `a run's state could not be read (${error.message}); set it aside with: aether-autonomy quarantine run ${badId}` }
  }
  let message
  if (st.stop === 'time') {
    const awake = readAwake(runPaths(mainRoot, st.id))
    const stale = awake && awake.staleSince > awake.last && now - awake.staleSince > 2 * AWAKE_BEAT_MS
    message = `autonomous run ${st.id} reached its time ceiling (${st.hours.elapsed}h / ${st.hours.ceiling}h)`
    message += stale
      ? '. The heartbeat is overdue. Start nothing. Check aether-autonomy status after the next beat to confirm the ceiling before closing.'
      : '; close it with: aether-autonomy end --outcome ceiling'
  }
  else if (st.stop === 'cost') message = `autonomous run ${st.id} reached its spend ceiling ($${st.usd.spent} / $${st.usd.ceiling}); close it with: aether-autonomy end --outcome ceiling`
  else if (st.stop === 'quota') {
    const endClause = others.length
      ? others.map(({ run }) => `aether-autonomy end ${run.id} --outcome incomplete`).join(' or ')
      : 'aether-autonomy end --outcome incomplete'
    message = `autonomous run ${st.id} is paused by the quota brake (${st.quota.percentUsed}% used; resumeAt ${st.quota.resumeAt || 'pending'}); it is paused, not ended; start nothing of this run and wait until it resumes; and only an old run that another session left open is closed, with: ${endClause}`
  }
  else return null
  return { stop: st.stop, id: st.id, hours: st.hours, usd: st.usd, quota: st.quota, message }
}

function spend(mainRoot, usd, source, { now = Date.now(), dataDir, session = null, env = process.env } = {}) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) throw new Error(`invalid spend: ${usd}`)
  if (typeof source !== 'string' || source === '') throw new Error('a spend needs a source')
  const sel = selectRun(mainRoot, { session })
  if (!sel.ok) throw new Error(sel.message)
  const { run, paths } = sel.item
  const entry = { source, usd, at: new Date(now).toISOString() }
  const index = run.spend.findIndex((e) => e.source === source)
  if (index === -1) run.spend.push(entry)
  else run.spend[index] = entry
  resumeAfterWait(run, now)
  writeJsonFile(paths.runFile, run)
  return statusOfRun(run, paths, now, { mainRoot, dataDir, env })
}

// Closing the run records its spend split and, for a `ceiling` outcome, the ceiling that cut it (R32), in run.json
// (spendTotals, stop) and in the diary. `stop` is 'hours' or 'usd' when the run was over that ceiling at the close.
// A figure that is not exact is marked `incomplete`; an unreadable record never stops the close.
function end(mainRoot, outcome, { now = Date.now(), session = null, id = null, dataDir, env = process.env } = {}) {
  assertOutcome(outcome)
  const sel = selectRun(mainRoot, { session, id })
  if (!sel.ok) throw new Error(sel.message)
  const { run, paths } = sel.item
  resumeAfterWait(run, now)
  const data = resolveDataDir(dataDir, env)
  const split = spendOfRun(run, now, { mainRoot, dataDir: data, env })
  const st = statusOfRun(run, paths, now, { mainRoot, dataDir: data, env, split })
  const cut = st.stop === 'time' ? 'hours' : st.stop === 'cost' ? 'usd' : null
  run.ended = new Date(now).toISOString()
  // A pause still open at the close ends with the run (finding 4, review 2): its wait is bounded by the close,
  // not by the moment someone reads the report.
  for (const pause of run.quotaPauses || []) if (pause && typeof pause === 'object' && pause.resumed === null) pause.resumed = run.ended
  run.outcome = outcome
  run.spendTotals = { seats: split.seats, lead: split.lead, ...(split.incomplete ? { incomplete: true } : {}) }
  run.stop = outcome === 'ceiling' ? cut : null
  if (outcome === 'ceiling') fs.appendFileSync(paths.diary, ceilingDiaryLine(run.ended, st, split, cut))
  writeJsonFile(paths.runFile, run)
  return run
}

// The diary line that says whether a `ceiling` close came from the hours or the dollars (R32).
function ceilingDiaryLine(iso, st, split, cut) {
  const head = `\n## Fin ${iso}\n\n- Terminó en ceiling`
  if (cut === 'hours') return `${head} por tope de horas (${st.hours.elapsed} h de ${st.hours.ceiling} h).\n`
  if (cut === 'usd') return `${head} por tope de dólares (US$ ${split.spent} de US$ ${st.usd.ceiling}; Lead US$ ${split.lead}, asientos US$ ${split.seats}${split.incomplete ? '; cifra incompleta' : ''}).\n`
  return `${head} sin tope alcanzado al cerrar.\n`
}

// Hands an open run to a new session after a restart without reading a transcript or asking for a quote.
function continueRun(mainRoot, id, { session = null, now = Date.now(), dataDir, env = process.env } = {}) {
  if (!session) {
    return { ok: false, reason: 'continue needs the session id of the caller; pass --session <id> or set CLAUDE_CODE_SESSION_ID' }
  }
  const sel = selectRun(mainRoot, { id: id ?? '' })
  if (!sel.ok) return { ok: false, reason: sel.message }
  const { run, paths } = sel.item
  const iso = new Date(now).toISOString()
  if (run.session === session) {
    if (resumeByOwner(run, iso)) writeJsonFile(paths.runFile, run)
    return { ok: true, run, from: session, unchanged: true }
  }
  const own = openRuns(mainRoot).find((item) => item.run.session === session && item.paths.dir !== paths.dir)
  if (own) {
    return { ok: false, reason: `session ${session} already has run ${own.run.id} open; close it before continuing another` }
  }
  const from = run.session || null
  const prev = Array.isArray(run.previousSessions) ? run.previousSessions : []
  run.previousSessions = from ? [...prev, from] : [...prev]
  run.session = session
  // When each earlier session stopped holding the run: its Lead's spend counts up to there only.
  if (from) run.handovers = [...(Array.isArray(run.handovers) ? run.handovers : []), { session: from, at: iso }]
  if (!from && !run.unattributedBefore) run.unattributedBefore = iso
  resumeByOwner(run, iso)
  writeJsonFile(paths.runFile, run)
  // The closed time since the last beat of the old session is a suspension or a wait between sessions: discount it now.
  recordBeat(mainRoot, session, now, { dataDir, env })
  fs.appendFileSync(
    paths.diary,
    `\n## Continuación ${iso}\n\n- La corrida pasa de la sesión ${from || 'sin sesión'} a la sesión ${session}.\n`,
  )
  return { ok: true, run, from }
}

function resolveDataDir(dataDir, env = process.env) {
  return dataDir === undefined || dataDir === null ? runDataDir(env) : dataDir
}

function quotaStateFile(dataDir) {
  return path.join(dataDir, 'quota', 'state.json')
}

function readNotified(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(quotaStateFile(dataDir), 'utf8'))
    if (!isObject(value)) return { five_hour: null, seven_day: null }
    return {
      five_hour: typeof value.five_hour === 'string' ? value.five_hour : null,
      seven_day: typeof value.seven_day === 'string' ? value.seven_day : null,
    }
  } catch {
    return { five_hour: null, seven_day: null }
  }
}

// How each window's last warning fared, { resetsAt, sent, reason } by kind.
function readNotices(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(quotaStateFile(dataDir), 'utf8'))
    return isObject(value) && isObject(value.notices) ? value.notices : {}
  } catch {
    return {}
  }
}

// A pause recorded after its window was already warned about arrives as a bare 'sent': the warning's own outcome
// (on screen, or not sent and why) is the true one, so it is kept.
function settledNotice(dataDir, kind, resetsAt, notice) {
  const earlier = readNotices(dataDir)[kind]
  if (!notice.sent || notice.reason !== null || !isObject(earlier) || earlier.resetsAt !== resetsAt) return notice
  return normalizeNotify(earlier)
}

function writeNotified(dataDir, kind, resetsAt, now, notice) {
  const notices = { ...readNotices(dataDir), [kind]: { resetsAt, sent: notice.sent, reason: notice.reason } }
  const next = { ...readNotified(dataDir), [kind]: resetsAt, notices, updatedAt: new Date(now).toISOString() }
  writeJsonFile(quotaStateFile(dataDir), next)
}

// A call that reports no notice at all is 'not-reported': no channel is ever assumed (R29).
function normalizeNotify(notify) {
  const source = notify === undefined || notify === null ? { sent: false, reason: 'not-reported' } : notify
  const sent = Boolean(source && source.sent)
  return { sent, reason: sent ? (source.reason ?? null) : (source.reason ?? 'not-reported') }
}

// 'screen' is the notice shown on the screen when there is no channel (R29); a sent push says only enviado.
function noticeLine(notify) {
  if (notify.sent && notify.reason === 'screen') return '- Aviso al dueño: en pantalla.'
  return notify.sent ? '- Aviso al dueño: enviado.' : `- Aviso al dueño: no enviado (${notify.reason}).`
}

function activePause(run, now) {
  if (!run || run.brakeOff) return null
  for (let i = run.quotaPauses.length - 1; i >= 0; i--) {
    const pause = run.quotaPauses[i]
    if (now < Date.parse(pause.resumeAt)) {
      return { run: run.id, resetsAt: pause.resetsAt, resumeAt: pause.resumeAt, percentUsed: pause.percentUsed }
    }
  }
  return null
}

function brakeSettings(mainRoot, { session = null, now = Date.now(), dataDir, env } = {}) {
  const dir = resolveDataDir(dataDir, env)
  const fromFile = session ? readBrakeSettings(dir, session) : null
  const { threshold, push } = fromFile || { threshold: 95, push: false }
  const open = openRuns(mainRoot)
  let run = null
  let paused = null
  if (session) {
    const sel = selectRun(mainRoot, { session })
    run = sel.ok ? sel.item.run : null
    paused = activePause(run, now)
  } else {
    run = open[0] ? open[0].run : null
    for (const item of open) {
      paused = activePause(item.run, now)
      if (paused) break
    }
  }
  const last = run ? lastPauseOf(run) : null
  return {
    threshold,
    push,
    openRun: run ? run.id : null,
    brakeOff: Boolean(run && run.brakeOff),
    paused,
    // The mod's hourly check of a full window stops once the pause reads as resumed. A plain command after the reset
    // ends the pause for the hours (R31) but says nothing about the window, so only another resume reads as one.
    lastPause: last ? { resumeAt: last.resumeAt, resumed: last.resumedBy === 'command' ? null : last.resumed ?? null } : null,
    notified: readNotified(dir),
  }
}

function recordCrossingForRun({ run, paths }, { percentUsed, resetsAt, threshold, notice, now }) {
  if (run.brakeOff) {
    const at = new Date(now).toISOString()
    run.quotaCrossings.push({ at, percentUsed, threshold, resetsAt, notify: notice })
    writeJsonFile(paths.runFile, run)
    fs.appendFileSync(
      paths.diary,
      `\n## Cruce de cuota sin detención ${at}\n\n- Ventana de 5 horas al ${percentUsed}% (umbral ${threshold}%); reinicia ${resetsAt}.\n${noticeLine(notice)}\n- El freno estaba apagado por las palabras del dueño: «${run.brakeOff.quote}».\n`,
    )
    return { recorded: true, paused: false, brakeOff: true, run: run.id, quote: run.brakeOff.quote }
  }
  const existing = run.quotaPauses.find((pause) => pause.resetsAt === resetsAt)
  if (existing) {
    return { recorded: true, paused: now < Date.parse(existing.resumeAt), duplicate: true, run: run.id, resetsAt: existing.resetsAt, resumeAt: existing.resumeAt }
  }
  const started = new Date(now).toISOString()
  const resumeAt = new Date(Date.parse(resetsAt) + RESUME_MARGIN_MS).toISOString()
  for (const pause of run.quotaPauses) {
    if (!pause || typeof pause !== 'object' || pause.resumed !== null) continue
    const endMs = Math.min(Date.parse(pause.resumeAt), now)
    pause.resumed = new Date(Number.isFinite(endMs) ? endMs : now).toISOString()
  }
  run.quotaPauses.push({ started, percentUsed, threshold, resetsAt, resumeAt, resumed: null, notify: notice, savedUnits: [] })
  writeJsonFile(paths.runFile, run)
  fs.appendFileSync(
    paths.diary,
    `\n## Pausa de cuota ${started}\n\n- Ventana de 5 horas al ${percentUsed}% (umbral ${threshold}%); reinicia ${resetsAt}; la corrida se retoma ${resumeAt}.\n${noticeLine(notice)}\n`,
  )
  return { recorded: true, paused: true, run: run.id, resetsAt, resumeAt }
}

function summarizeCrossing(res) {
  const entry = { run: res.run, paused: res.paused }
  if (res.duplicate) entry.duplicate = true
  if (res.brakeOff) entry.brakeOff = true
  return entry
}

function recordCrossing(mainRoot, { kind, percentUsed, resetsAt, threshold, notify = { sent: false, reason: 'not-reported' } } = {}, { now = Date.now(), dataDir, session = null, env } = {}) {
  if (!WINDOW_KINDS.includes(kind)) throw new Error(`unknown window kind: ${kind}`)
  if (typeof percentUsed !== 'number' || !Number.isFinite(percentUsed) || percentUsed < 0) throw new Error(`invalid percent: ${percentUsed}`)
  if (typeof resetsAt !== 'string' || !Number.isFinite(Date.parse(resetsAt))) throw new Error(`invalid resetsAt: ${resetsAt}`)
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0) throw new Error(`invalid threshold: ${threshold}`)
  const dir = resolveDataDir(dataDir, env)
  const notice = settledNotice(dir, kind, resetsAt, normalizeNotify(notify))
  writeNotified(dir, kind, resetsAt, now, notice)
  if (kind === 'seven_day') return { recorded: false, paused: false, reason: 'weekly' }
  const open = openRuns(mainRoot)
  if (!open.length) return { recorded: false, paused: false, reason: 'no-run' }
  const results = open.map((item) => recordCrossingForRun(item, { percentUsed, resetsAt, threshold, notice, now }))
  const runsList = results.map(summarizeCrossing)
  if (session) {
    const sel = selectRun(mainRoot, { session })
    if (!sel.ok) return { recorded: true, paused: false, run: null, reason: 'no-run', runs: runsList }
    const own = results.find((r) => r.run === sel.item.run.id) || results[0]
    return { ...own, runs: runsList }
  }
  return { ...results[0], runs: runsList }
}

function brakeOff(mainRoot, { quote, session } = {}, { configDir, now = Date.now(), env } = {}) {
  const sel = selectRun(mainRoot, { session })
  if (!sel.ok) return sel.code === 'no-run' ? { ok: false, reason: sel.message } : { ok: false, reason: sel.message, code: sel.code }
  const verified = verifyQuote(session, quote, { configDir, env })
  if (!verified.ok) return { ok: false, reason: verified.reason }
  const { run, paths } = sel.item
  const record = { quote, session, time: verified.time, added: new Date(now).toISOString() }
  run.brakeOff = record
  // The owner's words end an open wait too: what the run does from now on counts against its hours.
  for (const pause of run.quotaPauses) {
    if (pause && typeof pause === 'object' && pause.resumed === null) {
      pause.resumed = record.added
      pause.resumedBy = 'owner'
    }
  }
  writeJsonFile(paths.runFile, run)
  return { ok: true, brakeOff: record }
}

function readSwarmState(mainRoot, swarmRunId) {
  const stateFile = path.join(runDir(mainRoot, swarmRunId), 'state.json')
  if (!fs.existsSync(stateFile)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function attributeSavedRuns(mainRoot, open, swarmRunId, now) {
  const state = readSwarmState(mainRoot, swarmRunId)
  if (!state) return open.length === 1 ? open : []
  if (typeof state.session === 'string' && state.session) {
    return open.filter(({ run }) => !run.session || runSessions(run).has(state.session))
  }
  const compiledMs = typeof state.compiledAt === 'string' ? Date.parse(state.compiledAt) : NaN
  if (!Number.isFinite(compiledMs)) return open.length === 1 ? open : []
  return open.filter(({ run }) => {
    const startMs = Date.parse(run.started)
    const endMs = run.ended ? Date.parse(run.ended) : now
    return Number.isFinite(startMs) && Number.isFinite(endMs) && compiledMs >= startMs && compiledMs <= endMs
  })
}

function recordSaved(mainRoot, saved, { now = Date.now() } = {}) {
  if (!isObject(saved) || !isRunId(saved.run) || !Array.isArray(saved.units)) throw new Error('a saved record needs a run and its units')
  const open = openRuns(mainRoot)
  if (!open.length) return { recorded: false, reason: 'no-run' }
  const targets = attributeSavedRuns(mainRoot, open, saved.run, now)
  if (!targets.length) return { recorded: false, reason: 'no-attribution' }
  const pausedTargets = targets.filter(({ run }) => run.quotaPauses.length > 0)
  if (!pausedTargets.length) return { recorded: false, reason: 'no-pause' }
  const entries = saved.units
    .filter((unit) => unit && unit.branch && unit.head && !unit.merged)
    .map((unit) => ({ swarmRun: saved.run, task: unit.task, branch: unit.branch, head: unit.head }))
  if (entries.length) {
    const list = entries.map((entry) => `\`${entry.task}\` en \`${entry.branch}\` (${entry.head})`).join(', ')
    for (const { run, paths } of pausedTargets) {
      const lastPause = run.quotaPauses[run.quotaPauses.length - 1]
      if (!Array.isArray(lastPause.savedUnits)) lastPause.savedUnits = []
      for (const entry of entries) {
        const index = lastPause.savedUnits.findIndex((unit) => unit && unit.swarmRun === entry.swarmRun && unit.task === entry.task)
        if (index === -1) lastPause.savedUnits.push(entry)
        else lastPause.savedUnits[index] = entry
      }
      writeJsonFile(paths.runFile, run)
      fs.appendFileSync(paths.diary, `- Guardadas (${saved.at}): ${list}.\n`)
    }
  }
  const out = { recorded: true, run: pausedTargets[0].run.id, savedUnits: entries }
  if (pausedTargets.length > 1) out.runs = pausedTargets.map(({ run }) => run.id)
  return out
}

const AUTHOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/

function isValidAuthor(author) {
  return typeof author === 'string' && author.length > 0 && author.length <= 39 && AUTHOR_PATTERN.test(author)
}

function trustAuthor(dataDir, { author, quote, session, remove = false }, { configDir, now = Date.now(), env } = {}) {
  if (!isValidAuthor(author)) return { ok: false, reason: `invalid author: ${author}` }
  const verified = verifyQuote(session, quote, { configDir, allowNegation: remove, env })
  if (!verified.ok) return { ok: false, reason: verified.reason }

  const targetDir = dataDir || runSharedDir()
  const file = trustedFile(targetDir)
  let data = { authors: [], log: [] }
  if (fs.existsSync(file)) {
    try {
      const read = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (isObject(read)) {
        if (Array.isArray(read.authors)) data.authors = read.authors
        if (Array.isArray(read.log)) data.log = read.log
      }
    } catch {
      data = { authors: [], log: [] }
    }
  } else {
    data.authors = readTrusted(!dataDir || path.resolve(targetDir) === path.resolve(runSharedDir()) ? null : targetDir)
  }

  const normalizedAuthor = author.toLowerCase()
  if (remove) {
    if (!data.authors.includes(normalizedAuthor)) {
      return { ok: true, authors: data.authors }
    }
    data.authors = data.authors.filter((a) => a !== normalizedAuthor)
  } else {
    if (!data.authors.includes(normalizedAuthor)) {
      data.authors.push(normalizedAuthor)
    }
  }

  data.log.push({
    action: remove ? 'remove' : 'add',
    author: normalizedAuthor,
    quote,
    session,
    time: verified.time,
    added: new Date(now).toISOString(),
  })

  writeJsonFile(file, data)
  return { ok: true, authors: data.authors }
}

module.exports = {
  CLASSES,
  SCOPES,
  OUTCOMES,
  MIN_QUOTE,
  RESUME_MARGIN_MS,
  normalize,
  findQuote,
  verifyQuote,
  relativeQuote,
  autonomyDir,
  runPaths,
  loadCeilings,
  readGrants,
  quarantine,
  grant,
  revoke,
  check,
  list,
  openRuns,
  formatRunList,
  runSessions,
  selectRun,
  runsFor,
  activePause,
  attributeSavedRuns,
  readSwarmState,
  start,
  extend,
  approvedPlanText,
  ceilingsFromPlan,
  launchRefusal,
  spend,
  status,
  statusPeek,
  end,
  continueRun,
  AWAKE_BEAT_MS,
  AWAKE_GAP_MS,
  recordBeat,
  brakeSettings,
  recordCrossing,
  brakeOff,
  recordSaved,
  trustAuthor,
  abandonedRuns,
}
