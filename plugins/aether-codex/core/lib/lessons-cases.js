'use strict'

// Cases of the learning ledger (spec 066 R1 to R9, R19): groups the mentions of one cause into a case, names the
// job of each mention, keeps the case decisions and the reversible archive in append-only JSONL files, all offline.
// Family: lessons.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { isObject, readTextOrEmpty } = require('./common.js')

const CASES_FILE = path.join('.aether', 'lessons-cases.jsonl')
const ARCHIVE_FILE = path.join('.aether', 'lessons-archive.jsonl')

const sha8 = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 8)

// The one normalization of a rule's text, shared with lessons.js (which imports it from here, so lib/ keeps no require cycle).
function normalizeRule(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
}

// spec 066 R3: removes each worktree root (with the path under it, keeping the relative part) and the line and column numbers.
function stripPlace(text, roots) {
  let out = String(text ?? '')
  for (const root of [...roots].sort((a, b) => String(b).length - String(a).length)) {
    const base = String(root).replace(/\/+$/, '')
    if (!base) continue
    const literal = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(literal + '(?![\\w.-])\\/?', 'g'), '')
  }
  return out
    .replace(/(?<![\w./-])(?:\/[^/\s:]+)*\/?(?:\.aether\/worktrees\/[^/\s]+\/[^/\s]+|\.claude\/worktrees\/[^/\s]+|\.worktrees\/[^/\s]+)\//g, '')
    .replace(/#L\d+/g, '')
    .replace(/:\d+(?::\d+)?/g, '')
    .replace(/\bline \d+\b/gi, '')
}

// spec 066 R3: the fingerprint of a cause, eight hex digits over the scope and the normalized rule, with no place in it.
function causeKey(entry, { roots = [] } = {}) {
  const scopes = Array.isArray(entry.scope) ? entry.scope : [entry.scope]
  const scope = scopes
    .filter((item) => typeof item === 'string')
    .map((item) => stripPlace(item, roots).trim())
    .join(',')
  return sha8(`${scope}\0${normalizeRule(stripPlace(entry.rule, roots))}`)
}

// spec 066 R4, R5: the job an evidence list names. A run is `run:<id>`; a delegate task is `task:<id>` with its `session:<sid>`.
function jobOf(evidence) {
  if (!Array.isArray(evidence)) return null
  const items = evidence.filter((item) => typeof item === 'string')
  const run = items.find((item) => /^run:.+/.test(item))
  if (run) return run
  const task = items.find((item) => /^task:.+/.test(item))
  const session = items.find((item) => /^session:.+/.test(item))
  if (task && session) return `task:${task.slice('task:'.length)}@${session.slice('session:'.length)}`
  return null
}

const swarmJob = (runId) => `run:${runId}`

const delegateJob = (session, task) => `task:${task}@${session}`

const timeOf = (text) => {
  const time = Date.parse(text)
  return Number.isNaN(time) ? -Infinity : time
}

const byAtThenId = (a, b) => {
  const at = String(a.at ?? '').localeCompare(String(b.at ?? ''))
  return at !== 0 ? at : String(a.id).localeCompare(String(b.id))
}

// spec 066 R1 to R5: groups the findings into cases. merge events unite causes by key; split events give one finding its own
// case; the last decision wins, and a merge that names a split finding's key takes that finding back.
function groupCases(findings, events, { roots = [] } = {}) {
  const members = findings.map((finding) => ({ finding, key: causeKey(finding, { roots }) }))
  const parent = new Map()
  const find = (key) => {
    if (!parent.has(key)) parent.set(key, key)
    let root = key
    while (parent.get(root) !== root) root = parent.get(root)
    return root
  }
  const split = new Set()
  for (const event of events) {
    if (!isObject(event)) continue
    if (event.event === 'merge' && Array.isArray(event.keys)) {
      const keys = event.keys.filter((key) => typeof key === 'string')
      for (const key of keys) find(key)
      // Keep the lowest key as the root, including keys with no pending findings.
      for (const key of keys.slice(1)) {
        const [lowest, highest] = [find(keys[0]), find(key)].sort()
        parent.set(highest, lowest)
      }
      for (const member of members) if (keys.includes(member.key)) split.delete(member.finding.id)
    } else if (event.event === 'split' && typeof event.finding === 'string') {
      split.add(event.finding)
    }
  }
  const groups = new Map()
  for (const member of members) {
    const groupKey = split.has(member.finding.id) ? `split:${member.finding.id}` : `root:${find(member.key)}`
    if (!groups.has(groupKey)) groups.set(groupKey, [])
    groups.get(groupKey).push(member)
  }
  const out = []
  for (const [groupKey, group] of groups) {
    const ordered = group.map((member) => ({ ...member.finding, key: member.key })).sort(byAtThenId)
    const oldest = ordered[0]
    const id = groupKey.startsWith('split:')
      ? `cas-${sha8(`${oldest.key}\0${oldest.id}`)}`
      : `cas-${find(oldest.key)}`
    const jobs = [...new Set(ordered.map((mention) => jobOf(mention.evidence)).filter((job) => job !== null))].sort()
    out.push({
      id,
      cause: oldest.cause,
      // The case's scope is relative, as in its key, so a kept rule matches the task paths it is delivered to; each mention keeps its own.
      scope: (Array.isArray(oldest.scope) ? oldest.scope : [oldest.scope]).map((item) => (typeof item === 'string' ? stripPlace(item, roots).trim() || item : item)),
      jobs,
      findings: ordered.map((mention) => mention.id),
      mentions: ordered.map((mention) => ({
        at: mention.at,
        cause: mention.cause,
        evidence: mention.evidence,
        harness: mention.harness,
        id: mention.id,
        rule: mention.rule,
        scope: mention.scope,
      })),
    })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

// spec 066 R7 to R9: the state of one case from its events. The rule is the last kept or rule lesson; the incident is open
// unless a close says corrected or dismissed; the issue is the latest link, or an issue given by a mention.
function caseState(events, caseId, mentions = []) {
  let rule = null
  let incident = 'open'
  const candidates = []
  for (const event of events) {
    if (!isObject(event) || event.case !== caseId) continue
    if ((event.event === 'kept' || event.event === 'rule') && typeof event.lesson === 'string') rule = event.lesson
    else if (event.event === 'close' && (event.as === 'corrected' || event.as === 'dismissed')) incident = event.as
    else if (event.event === 'link' && Number.isInteger(event.issue) && event.issue > 0) {
      candidates.push({ time: timeOf(event.at), issue: event.issue })
    }
  }
  for (const mention of mentions) {
    if (isObject(mention) && Number.isInteger(mention.issue) && mention.issue > 0) {
      candidates.push({ time: timeOf(mention.at), issue: mention.issue })
    }
  }
  let best = null
  for (const candidate of candidates) if (best === null || candidate.time >= best.time) best = candidate
  return { id: caseId, rule, incident, issue: best ? best.issue : null }
}

// spec 066 R7: an issue is a positive integer or an issue URL that ends in /issues/<n>. It never reaches the network.
function parseIssue(text) {
  const value = String(text ?? '').trim()
  const fail = () => new Error(`not an issue number or issue URL: ${value}`)
  if (/^\d+$/.test(value)) {
    const number = Number(value)
    if (number > 0 && Number.isSafeInteger(number)) return number
    throw fail()
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw fail()
  }
  const match = url.pathname.match(/\/issues\/(\d+)\/?$/)
  if ((url.protocol === 'https:' || url.protocol === 'http:') && match && Number(match[1]) > 0) return Number(match[1])
  throw fail()
}

const casesPath = (mainRoot) => path.join(mainRoot, CASES_FILE)
const archivePath = (mainRoot) => path.join(mainRoot, ARCHIVE_FILE)

// spec 066 R19: one JSON line per call, with at added when missing; a reader skips a malformed line.
function appendLine(file, record) {
  const line = { ...record, at: typeof record.at === 'string' ? record.at : new Date().toISOString() }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(line) + '\n')
}

function readLines(file) {
  const records = []
  for (const line of readTextOrEmpty(file).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (isObject(parsed)) records.push(parsed)
    } catch {
      // A malformed line is skipped, never thrown.
    }
  }
  return records
}

const appendCaseEvent = (mainRoot, event) => appendLine(casesPath(mainRoot), event)
const readCaseEvents = (mainRoot) => readLines(casesPath(mainRoot))
const appendArchive = (mainRoot, record) => appendLine(archivePath(mainRoot), record)
const readArchive = (mainRoot) => readLines(archivePath(mainRoot))

module.exports = {
  normalizeRule,
  causeKey,
  jobOf,
  swarmJob,
  delegateJob,
  groupCases,
  caseState,
  parseIssue,
  casesPath,
  archivePath,
  appendCaseEvent,
  readCaseEvents,
  appendArchive,
  readArchive,
}
