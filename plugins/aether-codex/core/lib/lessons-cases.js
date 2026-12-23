'use strict'

// Cases of the learning ledger (spec 066 R1 to R9, R19): groups the mentions of one cause into a case, names the
// job of each mention, keeps the case decisions and the reversible archive in append-only JSONL files, all offline.
// The decisions of the released fingerprint (0.55.0 to 1.1.1) stay readable next to the newer ones (#392).
// Family: lessons.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { escapeRegExp, isObject, isText, readTextOrEmpty } = require('./common.js')
const { normalizePattern } = require('./globs.js')

const CASES_FILE = path.join('.aether', 'lessons-cases.jsonl')
const ARCHIVE_FILE = path.join('.aether', 'lessons-archive.jsonl')
// Events written from here on: their keys come from the newer fingerprint, and a merge takes back only the split
// findings it names (`split:<pen-id>`). An event without it was written by a released version.
const EVENT_VERSION = 2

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

function stripRoots(text, roots) {
  let out = String(text ?? '')
  for (const root of [...roots].sort((a, b) => String(b).length - String(a).length)) {
    const base = String(root).replace(/\/+$/, '')
    if (!base) continue
    out = out.replace(new RegExp(escapeRegExp(base) + '(?![\\w.-])\\/?', 'g'), '')
  }
  return out.replace(/(?<![\w./-])(?:\/[^/\s:]+)*\/?(?:\.aether\/worktrees\/[^/\s]+\/[^/\s]+|\.claude\/worktrees\/[^/\s]+|\.worktrees\/[^/\s]+)\//g, '')
}

// A `:<line>` or `:<line>:<column>` after a file reference: a name with a known extension, a known file without one, or a
// script under bin/ or scripts/. Any other colon number stays (status:401, localhost:8080, res.status:403).
const EXTENSIONS =
  'astro|bash|bat|c|cc|cfg|cjs|clj|cljs|cmake|conf|cpp|cs|css|csv|cts|cxx|dart|diff|env|ex|exs|fish|gd|gdshader|go|gradle|graphql|gql|h|hcl|hh|hpp|hs|htm|html|ini|ipynb|java|jl|js|json|jsonc|jsonl|jsx|kt|kts|less|lock|log|lua|m|md|mdx|mjs|mk|ml|mli|mm|mts|nim|nix|patch|php|pl|pm|prisma|properties|proto|ps1|py|pyi|r|rb|rs|sass|scala|scss|sh|snap|sol|sql|svelte|svg|swift|tf|toml|tres|ts|tscn|tsv|tsx|txt|vue|xml|yaml|yml|zig|zsh'
const FILE_LINE = new RegExp(
  `(?<![\\w.@~+-])((?:[\\w.@~+-]*\\/)*(?:[\\w@~+-]*(?:\\.[\\w@~+-]+)*\\.(?:${EXTENSIONS})|Dockerfile|Gemfile|Makefile|Procfile|Rakefile)|(?:[\\w.@~+-]*\\/)*(?:bin|scripts)\\/[\\w.@~+-]+):\\d+(?::\\d+)?(?![\\w])`,
  'g',
)

// spec 066 R3: removes each worktree root (with the path under it, keeping the relative part) and the line and column numbers.
function stripPlace(text, roots) {
  return stripRoots(text, roots)
    .replace(/#L\d+/g, '')
    .replace(FILE_LINE, '$1')
    .replace(/\bline \d+\b/gi, '')
}

// The released strip, which removed every `:<digits>`. Only the ids and keys of released events are computed with it.
function releasedStrip(text, roots) {
  return stripRoots(text, roots)
    .replace(/#L\d+/g, '')
    .replace(/:\d+(?::\d+)?/g, '')
    .replace(/\bline \d+\b/gi, '')
}

const scopeList = (entry) => (Array.isArray(entry.scope) ? entry.scope : [entry.scope]).filter((item) => typeof item === 'string')

// The roots of one entry: the ones given, plus the worktrees its capture recorded, which keep its key once they are gone.
const rootsOf = (entry, roots) => (Array.isArray(entry.roots) ? [...roots, ...entry.roots.filter(isText)] : roots)

// spec 066 R3: the fingerprint of a cause, eight hex digits over the scope and the normalized rule, with no place in it.
function causeKey(entry, { roots = [] } = {}) {
  const all = rootsOf(entry, roots)
  const scope = [...new Set(scopeList(entry).map((item) => normalizePattern(stripPlace(item, all))).filter(Boolean))].sort().join(',')
  return sha8(`${scope}\0${normalizeRule(stripPlace(entry.rule, all))}`)
}

// The fingerprint of the released versions, over the scope in the order given.
function releasedCauseKey(entry, { roots = [] } = {}) {
  const scope = scopeList(entry)
    .map((item) => releasedStrip(item, roots).trim())
    .join(',')
  return sha8(`${scope}\0${normalizeRule(releasedStrip(entry.rule, roots))}`)
}

// Whether the released fingerprint dropped a number that the newer one keeps: it may have mixed this cause with another.
function wasMixable(entry, { roots = [] } = {}) {
  const all = rootsOf(entry, roots)
  return [entry.rule, ...scopeList(entry)].some((text) => /:\d/.test(stripPlace(text, all)))
}

// spec 066 R4, R5: the job an evidence list names. A run is `run:<id>`; a delegate task is `task:<id>` with its `session:<sid>`.
// `job:<run:…|task:…@…>` names it directly: a relaunch under a new task id is the job of the task it retries.
function jobOf(evidence) {
  if (!Array.isArray(evidence)) return null
  const items = evidence.filter((item) => typeof item === 'string')
  const named = items.find((item) => /^job:(run:|task:).+/.test(item))
  if (named) return named.slice('job:'.length)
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

const isNewer = (event) => Number(event.v) >= EVENT_VERSION
const isCauseKey = (key) => typeof key === 'string' && !key.startsWith('split:')
const stringKeys = (keys) => (Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : [])

// A union of keys whose root is the lowest one, so ids stay put as findings come and go.
function unionFind() {
  const parent = new Map()
  const find = (key) => {
    if (!parent.has(key)) parent.set(key, key)
    let root = key
    while (parent.get(root) !== root) root = parent.get(root)
    return root
  }
  const unite = (keys) => {
    for (const key of keys) find(key)
    for (const key of keys.slice(1)) {
      const [lowest, highest] = [find(keys[0]), find(key)].sort()
      parent.set(highest, lowest)
    }
  }
  return { find, unite, keys: () => [...parent.keys()] }
}

const splitId = (member) => `cas-${sha8(`${member.key}\0${member.finding.id}`)}`

// The case id of each finding as the released versions computed it: from the released merges and from every split, since
// a finding split at any time no longer belongs to the case it left.
function releasedCaseIds(members, events) {
  const union = unionFind()
  const split = new Set()
  for (const event of events) {
    if (!isObject(event)) continue
    if (event.event === 'merge' && !isNewer(event)) {
      const keys = stringKeys(event.keys)
      union.unite(keys)
      for (const member of members) if (keys.includes(member.released)) split.delete(member.finding.id)
    } else if (event.event === 'split' && typeof event.finding === 'string') {
      split.add(event.finding)
    }
  }
  return new Map(
    members.map((member) => [
      member.finding.id,
      split.has(member.finding.id) ? `cas-${sha8(`${member.released}\0${member.finding.id}`)}` : `cas-${union.find(member.released)}`,
    ]),
  )
}

// The union of merge and split events over the current findings. A finding sits on the node of its key, or on a node of its
// own once split; a newer merge brings it back only when it names it, and a released merge takes it back by key as before.
function unionOfEvents(members, events) {
  const union = unionFind()
  const nodeOf = new Map(members.map((member) => [member.finding.id, member.key]))
  const split = new Map()
  const namedCases = []
  let splits = 0
  for (const event of events) {
    if (!isObject(event)) continue
    if (event.event === 'merge' && Array.isArray(event.keys)) {
      const keys = stringKeys(event.keys)
      if (isNewer(event)) {
        const nodes = keys.map((key) => (key.startsWith('split:') ? split.get(key.slice('split:'.length))?.node : key)).filter(Boolean)
        // Naming one split case alone takes it back to the cause it came from.
        if (nodes.length === 1) for (const [, at] of split) if (at.node === nodes[0]) nodes.push(at.key)
        union.unite(nodes)
        if (Array.isArray(event.cases)) namedCases.push({ nodes, cases: event.cases.filter(isText) })
      } else {
        // A released key stands for the findings it was computed from, so two released keys join their newer ones too: those
        // captured by then, since a later one may be a cause that the released fingerprint only seemed to share.
        const nodes = new Set(keys)
        const then = timeOf(event.at)
        if (nodes.size > 1) for (const member of members) if (keys.includes(member.released) && timeOf(member.finding.at) <= then) nodes.add(member.key)
        union.unite([...nodes])
        for (const member of members) {
          if (!keys.includes(member.key) && !keys.includes(member.released)) continue
          split.delete(member.finding.id)
          nodeOf.set(member.finding.id, member.key)
        }
      }
    } else if (event.event === 'split' && typeof event.finding === 'string') {
      const member = members.find((item) => item.finding.id === event.finding)
      if (!member) continue
      const node = `split:${event.finding}:${++splits}`
      split.set(event.finding, { node, key: member.key })
      nodeOf.set(event.finding, node)
      union.find(node)
    }
  }
  return { union, nodeOf, namedCases }
}

// spec 066 R1 to R5: the cases of the findings, and for each case id what else names it: `aliases` (ids whose events apply),
// `released` (ids of released versions, whose released events apply), `keys`, `splitOnly` and `mixable`.
function groupWithMeta(findings, events, { roots = [] } = {}) {
  const members = findings.map((finding) => ({
    finding,
    key: causeKey(finding, { roots }),
    released: releasedCauseKey(finding, { roots }),
  }))
  const { union, nodeOf, namedCases } = unionOfEvents(members, events)
  const releasedIds = releasedCaseIds(members, events)
  const groups = new Map()
  for (const member of members) {
    const root = union.find(nodeOf.get(member.finding.id))
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(member)
  }
  const out = []
  const meta = new Map()
  for (const [root, group] of groups) {
    const ordered = group.map((member) => ({ ...member.finding, key: member.key })).sort(byAtThenId)
    const oldest = ordered[0]
    const splitOnly = root.startsWith('split:')
    let id = `cas-${root}`
    if (splitOnly) {
      const ids = group.map((member) => member.finding.id).sort()
      id = group.length === 1 ? splitId(group[0]) : `cas-${sha8(`split\0${ids.join(',')}`)}`
    }
    const nodes = union.keys().filter((node) => union.find(node) === root)
    const aliases = new Set([id])
    for (const node of nodes) if (isCauseKey(node)) aliases.add(`cas-${node}`)
    for (const member of group) if (nodeOf.get(member.finding.id).startsWith('split:')) aliases.add(splitId(member))
    for (const named of namedCases) if (named.nodes.some((node) => union.find(node) === root)) for (const item of named.cases) aliases.add(item)
    // A split member belongs to this group by its finding id. Its former
    // cause must never be carried into a later merge or a kept rule.
    const keys = splitOnly ? [...new Set(group.map((member) => member.key))] : nodes.filter(isCauseKey)
    const mixable = group.some((member) => wasMixable(member.finding, { roots }))
    meta.set(id, {
      aliases,
      released: new Set(group.map((member) => releasedIds.get(member.finding.id))),
      keys,
      splitOnly,
      mixable,
      // A released decision is about the findings captured by then: a mixable case takes none taken before all of its own.
      since: mixable ? Math.min(...group.map((member) => timeOf(member.finding.at))) : -Infinity,
    })
    const jobs = ordered.flatMap((mention) => (Array.isArray(mention.jobs) ? mention.jobs : [jobOf(mention.evidence)]))
    out.push({
      id,
      cause: oldest.cause,
      // An explicit merge can span several directories. Normalize against
      // each mention's own checkout before uniting their scopes.
      scope: [...new Set(ordered.flatMap((m) => scopeList(m).map((item) =>
        normalizePattern(stripPlace(item, rootsOf(m, roots))) || item)))].sort(),
      jobs: [...new Set(jobs.filter((job) => job !== null))].sort(),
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
  return { cases: out.sort((a, b) => a.id.localeCompare(b.id)), meta }
}

const groupCases = (findings, events, options) => groupWithMeta(findings, events, options).cases

// What names a case that has no pending finding: its id, the ids its merges joined to it, and the same for the released ids.
function aliasesOf(events, caseId) {
  const union = unionFind()
  for (const event of events) if (isObject(event) && event.event === 'merge') union.unite(stringKeys(event.keys).filter(isCauseKey))
  const aliases = new Set([caseId])
  const key = caseId.slice('cas-'.length)
  if (union.keys().includes(key)) {
    for (const other of union.keys()) if (union.find(other) === union.find(key)) aliases.add(`cas-${other}`)
  }
  for (const event of events) {
    if (!isObject(event) || event.event !== 'merge' || !Array.isArray(event.cases)) continue
    if (event.cases.some((item) => aliases.has(item))) for (const item of event.cases) if (isText(item)) aliases.add(item)
  }
  return aliases
}

// The events of a case under any of its ids, in file order, renamed to `caseId`. A released id only takes released events
// (at or after `since`), so a decision taken after the upgrade stays with its own cause.
function eventsOfCase(events, caseId, { aliases = new Set(), released = new Set(), since = -Infinity } = {}) {
  const fromReleased = (event) => !isNewer(event) && released.has(event.case) && timeOf(event.at) >= since
  return events
    .filter((event) => isObject(event) && (event.case === caseId || aliases.has(event.case) || fromReleased(event)))
    .map((event) => ({ ...event, case: caseId }))
}

// The kept and rule events, each with every key its merges joined to the ones it recorded (R5: a paraphrase stays tied).
function linkedRules(events) {
  const union = unionFind()
  for (const event of events) if (isObject(event) && event.event === 'merge') union.unite(stringKeys(event.keys).filter(isCauseKey))
  const known = union.keys()
  return events
    .filter((event) => isObject(event) && (event.event === 'rule' || event.event === 'kept'))
    .map((event) => ({
      ...event,
      keys: [...new Set(stringKeys(event.keys).flatMap((key) => (known.includes(key) ? known.filter((other) => union.find(other) === union.find(key)) : [key])))],
    }))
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
  const positive = (digits) => {
    const number = Number(digits)
    if (number > 0 && Number.isSafeInteger(number)) return number
    throw fail()
  }
  if (/^\d+$/.test(value)) return positive(value)
  let url
  try {
    url = new URL(value)
  } catch {
    throw fail()
  }
  const match = url.pathname.match(/\/issues\/(\d+)\/?$/)
  if ((url.protocol === 'https:' || url.protocol === 'http:') && match) return positive(match[1])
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

const appendCaseEvent = (mainRoot, event) => appendLine(casesPath(mainRoot), { ...event, v: EVENT_VERSION })
const readCaseEvents = (mainRoot) => readLines(casesPath(mainRoot))
const appendArchive = (mainRoot, record) => appendLine(archivePath(mainRoot), record)
const readArchive = (mainRoot) => readLines(archivePath(mainRoot))

module.exports = {
  normalizeRule,
  causeKey,
  releasedCauseKey,
  wasMixable,
  jobOf,
  swarmJob,
  delegateJob,
  groupCases,
  groupWithMeta,
  isNewer,
  aliasesOf,
  eventsOfCase,
  linkedRules,
  caseState,
  parseIssue,
  casesPath,
  archivePath,
  appendCaseEvent,
  readCaseEvents,
  appendArchive,
  readArchive,
}
