'use strict'

// Universal learning and errors ledger for spec 058: stores verified project rules in
// .agents/lessons.jsonl (git-tracked, shared across harnesses), auto-captures delegate and swarm
// rulings into git-excluded .aether/lessons-pending.jsonl, injects matching rules by scope,
// surfaces promotion candidates (skills at 2 known jobs, AGENTS.md/guard at 3; spec 066 R10), and prunes stale
// or dead-scope entries.
// Family: lessons.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { isObject, isText, parseJson, readTextOrEmpty, writeAtomic, withLock } = require('./common.js')
const { git, repoPaths } = require('./git.js')
const { matchesAny, normalizePattern, patternsOverlap } = require('./globs.js')
const { currentHarness, ensureExcluded } = require('./run.js')
const {
  aliasesOf,
  appendArchive,
  appendCaseEvent,
  caseState,
  causeKey,
  eventsOfCase,
  groupCases,
  groupWithMeta,
  isNewer,
  jobOf,
  linkedRules,
  normalizeRule,
  parseIssue,
  readArchive,
  readCaseEvents,
} = require('./lessons-cases.js')
const delivery = require('./lessons-delivery.js')

const LESSONS_FILE = path.join('.agents', 'lessons.jsonl')
const PENDING_FILE = path.join('.aether', 'lessons-pending.jsonl')
const SKILL_PROMOTE_HITS = 2
const AGENTS_PROMOTE_HITS = 3
const DEFAULT_STALE_DAYS = 90
const MAX_INJECT = 5
const MAX_INJECT_CHARS = 1500
const DAY_MS = 24 * 60 * 60 * 1000
const PROMOTE_KINDS = ['skill', 'agents', 'hook']
const VALID_STATUSES = ['active', 'promoted', 'retired', 'all']
// A private copy of the pending list made by ingest (spec 061 R3): lessons-pending.jsonl.<pid>.<ms>.work, where <ms> is the
// instant of the rename. A copy whose rename is older than this is the leftover of a run that died.
const PENDING_WORK = /^lessons-pending\.jsonl\.(\d+)\.(\d+)\.work$/
const WORK_STALE_MS = 10 * 60 * 1000

const USAGE =
  'usage: aether-lessons record --rule <text> [--scope <glob>]... [--cause <text>] [--evidence <text>]... [--job <run:id|task:id@session>]... [--case <cas-id>] [--id <id>] | list [--status active|promoted|retired|all] | match [--path <glob>]... [--max N] | candidates | promote --id <id> --to skill|agents|hook --target <path> | retire --id <id> [--reason <text>] | prune [--days N] [--dry-run] | pending | ingest [--from <file> | --keep <id>... --drop <id>...] | case merge <cas-id>... | case split <pen-id> | case link <cas-id> --issue <number|URL> | case close <cas-id> [--as corrected|dismissed] | case show <cas-id> | restore --id <pen-… | les-…> | recurrences'

// Ledger functions take the root whose .agents/ holds the ledger: the worktree the caller works in (spec 061 R4).
// Pending functions take the main checkout, whose .aether/ holds the pending list shared by every worktree.
const lessonsPath = (mainRoot) => path.join(mainRoot, LESSONS_FILE)
const pendingPath = (mainRoot) => path.join(mainRoot, PENDING_FILE)
// A reader may skip a damaged line. A writer must preserve the entire
// ledger and stop before even the first archive event if a row is unreadable.
const withLedger = (ledgerRoot, fn) => withLock(lessonsPath(ledgerRoot), () => {
  readEntries(lessonsPath(ledgerRoot), isLessonEntry, { strict: true })
  return fn()
})
const isLessonEntry = (r) => isObject(r) && isText(r.id) && isText(r.rule)
const isPendingEntry = (r) => isObject(r) && isText(r.rule)

function normalizeScope(scope) {
  const list = Array.isArray(scope) ? scope : scope == null ? [] : [scope]
  const cleaned = list
    .filter(isText)
    .map((entry) => normalizePattern(entry))
    .filter(Boolean)
  return cleaned.length > 0 ? [...new Set(cleaned)].sort() : ['*']
}

function lessonId(scope, rule) {
  const key = `${normalizeScope(scope).join(',')}\0${normalizeRule(rule)}`
  return `les-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}`
}

function readEntries(file, check, { strict = false } = {}) {
  const text = readTextOrEmpty(file)
  if (!text) return []
  const items = []
  for (const [index, line] of text.split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = parseJson(trimmed, file)
      if (check(parsed)) {
        items.push(parsed)
        continue
      }
    } catch {
      // Ordinary reads continue to show every other usable line.
    }
    if (strict) throw new Error('Repair lessons.jsonl at line ' + (index + 1) + ' before saving lessons')
  }
  return items
}

function readLessons(mainRoot) {
  return readEntries(lessonsPath(mainRoot), isLessonEntry)
}

function readPending(mainRoot) {
  return readEntries(pendingPath(mainRoot), isPendingEntry)
}

// The id of a pending line (spec 061 R1): pen- and the first 8 hex digits of the SHA-1 of its scope, normalized rule and at.
function pendingId(entry) {
  const key = `${normalizeScope(entry.scope).join(',')}\0${normalizeRule(entry.rule)}\0${String(entry.at ?? '')}`
  return `pen-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}`
}

const isIssue = (issue) => Number.isInteger(issue) && issue > 0

// The findings of pending lines, one per id, in file order: two lines with the same id are one finding (spec 061 R1). A finding
// carries the issue of its line when the line names one (spec 066 R7), and the worktrees its capture recorded; `pending`
// prints neither. Lines of one id that differ (captures of one millisecond before #392) keep all their evidence and jobs.
function findingsOf(entries) {
  const seen = new Map()
  const jobs = new Map()
  for (const entry of entries) {
    const id = pendingId(entry)
    const evidence = Array.isArray(entry.evidence) ? entry.evidence : []
    let finding = seen.get(id)
    if (!finding) {
      finding = {
        id,
        scope: normalizeScope(entry.scope),
        rule: entry.rule,
        cause: entry.cause ?? null,
        evidence,
        harness: entry.harness ?? null,
        at: entry.at ?? null,
      }
      seen.set(id, finding)
      jobs.set(id, new Set())
    } else {
      finding.evidence = [...new Set([...finding.evidence, ...evidence])]
    }
    if (isIssue(entry.issue)) finding.issue = entry.issue
    if (Array.isArray(entry.roots)) finding.roots = [...new Set([...(finding.roots ?? []), ...entry.roots.filter(isText)])]
    const job = jobOf(evidence)
    if (job !== null) jobs.get(id).add(job)
  }
  for (const [id, found] of jobs) if (found.size > 1) seen.get(id).jobs = [...found]
  return [...seen.values()]
}

const pendingFindings = (mainRoot) => findingsOf(readPending(mainRoot))

// One line per entry; the caller holds the list's lock.
function appendLines(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const entry of entries) fs.appendFileSync(file, JSON.stringify(entry) + '\n')
}

function appendPending(mainRoot, entries) {
  if (entries.length === 0) return
  const file = pendingPath(mainRoot)
  withLock(file, () => appendLines(file, entries))
}

// A new capture that would share the id of a different one (same rule, scope and millisecond, other evidence or issue)
// moves on a millisecond, so the job and the issue of neither are lost. An identical capture stays one finding.
function appendCaptured(mainRoot, entry) {
  const file = pendingPath(mainRoot)
  withLock(file, () => {
    const lines = readEntries(file, isPendingEntry)
    let line = entry
    while (lines.some((other) => pendingId(other) === pendingId(line) && !isDeepStrictEqual(other, line))) {
      line = { ...line, at: new Date(Date.parse(line.at) + 1).toISOString() }
    }
    appendLines(file, [line])
  })
}

// Gives back to the list the lines of every private copy whose rename is older than WORK_STALE_MS (spec 061 R3). A younger
// copy belongs to a run in progress and is never touched. The age comes from the name, never from the file's mtime.
function recoverStale(mainRoot, now = Date.now()) {
  const dir = path.dirname(pendingPath(mainRoot))
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const match = PENDING_WORK.exec(name)
    if (!match) continue
    const renamedAt = Number(match[2])
    if (!Number.isFinite(renamedAt) || now - renamedAt <= WORK_STALE_MS) continue
    const copy = path.join(dir, name)
    appendPending(mainRoot, readEntries(copy, isPendingEntry))
    fs.rmSync(copy, { force: true })
  }
}

// The pending findings after giving back the leftovers of dead runs: what `aether-lessons pending` prints.
function listPending(mainRoot) {
  recoverStale(mainRoot)
  return pendingFindings(mainRoot)
}

function writeLessons(mainRoot, rows) {
  const body = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '')
  writeAtomic(lessonsPath(mainRoot), body)
}

function cleanEvidence(evidence) {
  const raw = Array.isArray(evidence) ? evidence : evidence == null ? [] : [evidence]
  return [...new Set(raw.filter(isText).map((s) => s.trim()).filter(Boolean))]
}

// The distinct known jobs of a list (spec 066 R11, R12): a job is text; an empty or missing one counts for nothing.
const distinctJobs = (jobs) => [...new Set((Array.isArray(jobs) ? jobs : []).filter(isText).map((job) => job.trim()).filter(Boolean))]

// The jobs of a row by cause (#392): '' holds the jobs not recorded for a split case, and each split case keeps its own, so two
// causes that share their words never add up to a proposal. `jobs` stays the union of them all.
function jobsByCause(row) {
  const groups = {}
  for (const [cause, jobs] of Object.entries(isObject(row.jobGroups) ? row.jobGroups : {})) groups[cause] = distinctJobs(jobs)
  const grouped = new Set(Object.values(groups).flat())
  const loose = distinctJobs(row.jobs).filter((job) => !grouped.has(job))
  if (loose.length > 0) groups[''] = [...new Set([...(groups[''] ?? []), ...loose])]
  return groups
}

// The independent jobs that met one cause of the row.
const jobCount = (row) => Math.max(0, ...Object.values(jobsByCause(row)).map((jobs) => jobs.length))

// A job is `run:<id>` or `task:<id>@<session>` (spec 066 R4, R5). The CLI refuses any other value (spec 066 R10).
const JOB_SHAPE = /^(run:\S+|task:\S+@\S+)$/
function parseJob(job) {
  const trimmed = String(job).trim()
  if (!JOB_SHAPE.test(trimmed)) throw new Error(`invalid --job: ${job}`)
  return trimmed
}

// Adds a rule to rows, or counts a hit on the rule it matches (spec 058). The caller writes rows; a batch writes once.
// `jobs` (spec 066 R10 to R12) names the jobs that met the rule: with it the row stores the distinct jobs and its hits grow by one
// per job it did not have yet; without it hits grow by one per call and the row keeps the jobs it had. `group` is the split case
// those jobs belong to, or '' (#392). The caller writes rows.
function upsertLesson(rows, { rule, scope = ['*'], cause = 'manual', evidence = [], id = null, harness = currentHarness(), jobs = null, group = '', now = Date.now() } = {}) {
  if (!isText(rule) || !rule.trim()) throw new Error('record requires a non-empty --rule')
  const normScope = normalizeScope(scope)
  const cleanRule = rule.trim()
  const normKey = normalizeRule(cleanRule)
  const targetId = isText(id) && id.trim() ? id.trim() : lessonId(normScope, cleanRule)
  const iso = new Date(now).toISOString()
  const ev = cleanEvidence(evidence)
  const scopeKey = normScope.join(',')
  const jobList = Array.isArray(jobs) ? distinctJobs(jobs) : null

  let idx = rows.findIndex((r) => r.id === targetId)
  if (idx === -1) {
    idx = rows.findIndex((r) => normalizeScope(r.scope).join(',') === scopeKey && normalizeRule(r.rule) === normKey)
  }

  if (idx >= 0) {
    const existing = rows[idx]
    const known = distinctJobs(existing.jobs)
    const fresh = jobList ? jobList.filter((job) => !known.includes(job)) : []
    const base = Number.isInteger(existing.hits) && existing.hits > 0 ? existing.hits : 1
    const updated = {
      ...existing,
      hits: base + (jobList && jobList.length ? fresh.length : 1),
      evidence: [...new Set([...(Array.isArray(existing.evidence) ? existing.evidence : []), ...ev])],
      updatedAt: iso,
      lastHitAt: iso,
      ...(existing.status === 'retired' ? { status: 'active', retiredReason: null } : {}),
      ...(jobList ? { jobs: [...known, ...fresh] } : {}),
    }
    if (jobList && (group || isObject(existing.jobGroups))) {
      const groups = jobsByCause(existing)
      updated.jobGroups = { ...groups, [group]: [...new Set([...(groups[group] ?? []), ...jobList])] }
    }
    rows[idx] = updated
    return { lesson: updated, created: false }
  }

  const lesson = {
    id: targetId,
    status: 'active',
    scope: normScope,
    rule: cleanRule,
    cause: isText(cause) && cause.trim() ? cause.trim() : 'manual',
    evidence: ev,
    hits: jobList ? Math.max(1, jobList.length) : 1,
    harness: isText(harness) && harness.trim() ? harness.trim() : currentHarness(),
    createdAt: iso,
    updatedAt: iso,
    lastHitAt: iso,
    promotedTo: null,
    retiredReason: null,
    ...(jobList ? { jobs: jobList } : {}),
    ...(jobList && group ? { jobGroups: { [group]: jobList } } : {}),
  }
  rows.push(lesson)
  return { lesson, created: true }
}

function recordLesson(mainRoot, options = {}) {
  return withLedger(mainRoot, () => {
    const rows = readLessons(mainRoot)
    const result = upsertLesson(rows, options)
    writeLessons(mainRoot, rows)
    return result
  })
}

// Best-effort git-clean auto-capture to .aether/lessons-pending.jsonl: never throws.
// `issue` is the issue the Lead names for the finding; it is written only when it is a positive integer (spec 066 R7).
function capturePending(mainRoot, { rule, scope = ['*'], cause = 'captured', evidence = [], harness = currentHarness(), issue = null } = {}, { gitCommonDir = null, now = Date.now() } = {}) {
  try {
    if (!isText(mainRoot) || !isText(rule) || !rule.trim()) return false
    const commonDir = gitCommonDir || repoPaths(mainRoot).gitCommonDir
    ensureExcluded(commonDir)
    const entry = {
      scope: normalizeScope(scope),
      rule: rule.trim(),
      cause: isText(cause) && cause.trim() ? cause.trim() : 'captured',
      evidence: cleanEvidence(evidence),
      harness: isText(harness) && harness.trim() ? harness.trim() : currentHarness(),
      at: new Date(now).toISOString(),
    }
    if (isIssue(issue)) entry.issue = issue
    // The worktrees the line names are recorded, so its cause keeps the same key once they are removed (#392).
    const texts = [entry.rule, ...entry.scope]
    if (texts.some((text) => text.includes('/'))) {
      const named = worktreeRoots(mainRoot).filter((root) => texts.some((text) => text.includes(root)))
      if (named.length > 0) entry.roots = named
    }
    appendCaptured(mainRoot, entry)
    return true
  } catch {
    return false
  }
}

// The worktree roots of the repository: the cause fingerprint strips them from a rule (spec 066 R3). Outside a repository, none.
function worktreeRoots(mainRoot) {
  try {
    const res = git(['worktree', 'list', '--porcelain'], mainRoot, { allowFail: true })
    if (res.status !== 0) return []
    return res.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length))
  } catch {
    return []
  }
}

// The cases of the given findings, grouped with the case events of the main checkout (spec 066 R1 to R5).
const groupFindings = (findings, mainRoot, roots) => groupCases(findings, readCaseEvents(mainRoot), { roots })

// Resolves the named ids and refuses an incompatible selection (spec 066 R23). A case id names every finding of its case, a
// pen- id names its finding. --keep takes whole cases; --drop takes findings. A case that --keep takes and a finding of
// that case under --drop is a usage error, as is an unknown id (which is named).
function planSelection(cases, { keep = [], drop = [] } = {}) {
  const caseById = new Map(cases.map((c) => [c.id, c]))
  const ownerOf = new Map()
  for (const c of cases) for (const id of c.findings) ownerOf.set(id, c.id)
  const unknown = []
  const keepCases = new Set()
  for (const id of keep) {
    if (caseById.has(id)) keepCases.add(id)
    else if (ownerOf.has(id)) keepCases.add(ownerOf.get(id))
    else unknown.push(id)
  }
  const dropFindings = new Set()
  for (const id of drop) {
    if (caseById.has(id)) for (const finding of caseById.get(id).findings) dropFindings.add(finding)
    else if (ownerOf.has(id)) dropFindings.add(id)
    else unknown.push(id)
  }
  if (unknown.length > 0) throw new Error(`unknown finding id(s): ${[...new Set(unknown)].join(', ')}`)
  const droppedCases = new Set([...dropFindings].map((id) => ownerOf.get(id)))
  if ([...keepCases].some((id) => droppedCases.has(id))) throw new Error(USAGE)
  return { keepCases, dropFindings }
}

// The lesson a case already has, when this ledger holds it; another worktree's id is never given to new wording. A link of the
// released versions is not given to a cause their fingerprint mixed with another, unless the lesson states that cause (#392).
function linkedRule(events, caseId, info, rows, roots) {
  const held = (id) => rows.some((row) => row.id === id)
  const current = caseState(eventsOfCase(events, caseId, { aliases: info.aliases }), caseId).rule
  if (current && held(current)) return current
  const released = caseState(eventsOfCase(events, caseId, info), caseId).rule
  if (!released || !held(released)) return null
  if (!info.mixable) return released
  return rows.some((row) => row.id === released && info.keys.includes(causeKey(row, { roots }))) ? released : null
}

// Records the kept cases in one write of the ledger (spec 066 R23): each rule is the oldest mention, whole, with the evidence
// of every mention. Returns one result per case, in the order given.
function recordCases(ledgerRoot, cases, now, { events, meta, roots }) {
  return withLedger(ledgerRoot, () => {
    const rows = readLessons(ledgerRoot)
    const results = cases.map((c) => {
      const oldest = c.mentions[0]
      const at = Date.parse(oldest.at)
      const info = meta.get(c.id)
      return upsertLesson(rows, {
        id: linkedRule(events, c.id, info, rows, roots),
        rule: oldest.rule,
        scope: c.scope,
        cause: c.cause,
        evidence: c.mentions.flatMap((mention) => (Array.isArray(mention.evidence) ? mention.evidence : [])),
        harness: oldest.harness,
        jobs: c.jobs,
        group: info.splitOnly ? c.id : '',
        now: Number.isFinite(at) ? at : now,
      })
    })
    if (results.length > 0) writeLessons(ledgerRoot, rows)
    return results
  })
}

// spec 066 R7: the latest issue wins and the earlier ones stay in the case file: every issue a leaving mention names gets its
// link, dated as its mention, unless a link at or after that instant already records it.
function linkIssues(mainRoot, events, caseId, info, mentions) {
  const known = eventsOfCase(events, caseId, info).filter((event) => event.event === 'link')
  const named = mentions.filter((mention) => isIssue(mention.issue)).sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
  for (const mention of named) {
    const at = typeof mention.at === 'string' ? mention.at : new Date(0).toISOString()
    if (known.some((event) => event.issue === mention.issue && Date.parse(event.at) >= Date.parse(at))) continue
    const link = { event: 'link', case: caseId, issue: mention.issue, at }
    appendCaseEvent(mainRoot, link)
    known.push(link)
  }
}

const emptyIngest = (ledgerRoot) => ({
  ingested: 0,
  created: 0,
  updated: 0,
  dropped: 0,
  remaining: 0,
  lessons: readLessons(ledgerRoot),
  cases: [],
})

// Previews or resolves the pending list (spec 061 R2, R3; spec 066 R1 to R5, R23). Without --keep or --drop it prints the
// cases of the list (or of --from) and writes nothing. With --keep and --drop the list is renamed to a private copy first, so a
// line another session appends meanwhile lands in the new list and survives; the copy is worked on, the findings that stay go
// back with one append per line, and the copy is deleted. A kept case is recorded in one write of the ledger; every finding
// that leaves the list is archived before the rest are given back.
function ingestPending(mainRoot, { from = null, now = Date.now(), ledgerRoot = mainRoot, keep = [], drop = [], afterRename = null } = {}) {
  const roots = worktreeRoots(mainRoot)
  if (from) {
    const source = path.resolve(from)
    if (!fs.existsSync(source)) throw new Error(`pending file not found: ${source}`)
    return { cases: groupFindings(findingsOf(readEntries(source, isPendingEntry)), mainRoot, roots) }
  }

  recoverStale(mainRoot)
  if (keep.length === 0 && drop.length === 0) {
    return { cases: groupFindings(pendingFindings(mainRoot), mainRoot, roots) }
  }
  planSelection(groupFindings(pendingFindings(mainRoot), mainRoot, roots), { keep, drop })

  const list = pendingPath(mainRoot)
  const renamedAt = Date.now()
  const work = path.join(path.dirname(list), `${path.basename(list)}.${process.pid}.${renamedAt}.work`)
  let lines
  try {
    lines = withLock(list, () => {
      fs.renameSync(list, work)
      return readEntries(work, isPendingEntry)
    })
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyIngest(ledgerRoot)
    throw err
  }

  try {
    if (typeof afterRename === 'function') afterRename()
    const findings = findingsOf(lines)
    const byId = new Map(findings.map((finding) => [finding.id, finding]))
    const events = readCaseEvents(mainRoot)
    const { cases, meta } = groupWithMeta(findings, events, { roots })
    const plan = planSelection(cases, { keep, drop })
    const linesById = new Map()
    for (const entry of lines) {
      const id = pendingId(entry)
      if (!linesById.has(id)) linesById.set(id, [])
      linesById.get(id).push(entry)
    }

    const keptCases = cases.filter((c) => plan.keepCases.has(c.id))
    const droppedIds = findings.map((f) => f.id).filter((id) => plan.dropFindings.has(id))
    const keptIds = keptCases.flatMap((c) => c.findings)
    const leaving = new Set([...keptIds, ...droppedIds])

    const results = recordCases(ledgerRoot, keptCases, now, { events, meta, roots })
    for (const id of keptIds) appendArchive(mainRoot, { event: 'archive', kind: 'finding', id, reason: 'kept', before: linesById.get(id) })
    for (const id of droppedIds) appendArchive(mainRoot, { event: 'archive', kind: 'finding', id, reason: 'dropped', before: linesById.get(id) })

    for (const c of cases) linkIssues(mainRoot, events, c.id, meta.get(c.id), c.findings.filter((id) => leaving.has(id)).map((id) => byId.get(id)))
    keptCases.forEach((c, i) => {
      appendCaseEvent(mainRoot, { event: 'kept', case: c.id, keys: meta.get(c.id).keys, lesson: results[i].lesson.id })
    })
    for (const c of cases) {
      if (plan.keepCases.has(c.id) || c.findings.length === 0) continue
      if (!c.findings.every((id) => plan.dropFindings.has(id))) continue
      appendCaseEvent(mainRoot, { event: 'dropped', case: c.id, keys: meta.get(c.id).keys })
    }

    const stays = lines.filter((entry) => !leaving.has(pendingId(entry)))
    appendPending(mainRoot, stays)
    fs.rmSync(work, { force: true })
    const remaining = findingsOf(stays)
    let created = 0
    let updated = 0
    for (const result of results) {
      if (result.created) created++
      else updated++
    }
    return {
      ingested: keptCases.length,
      created,
      updated,
      dropped: droppedIds.length,
      remaining: remaining.length,
      lessons: readLessons(ledgerRoot),
      cases: groupFindings(remaining, mainRoot, roots),
    }
  } catch (err) {
    // The copy is given back whole: nothing stays lost when the run fails (S7 accepts that a kept line may repeat).
    appendPending(mainRoot, readEntries(work, isPendingEntry))
    fs.rmSync(work, { force: true })
    throw err
  }
}

const isWildcardScope = (scope) => normalizeScope(scope).some((g) => g === '*' || g === '**' || g === '**/*')

function lessonsSection(matched) {
  if (!Array.isArray(matched) || matched.length === 0) return ''
  const lines = matched.map((l) => `- [${l.id}] (hits: ${l.hits || 1}, scope: ${normalizeScope(l.scope).join(', ')}): ${l.rule}`)
  return ['## Project lessons (from .agents/lessons.jsonl)', '', 'Apply these verified project rules to the files you touch:', ...lines, ''].join('\n')
}

function lessonEpoch(lesson) {
  const t = Date.parse(lesson.lastHitAt || lesson.updatedAt || lesson.createdAt || '')
  return Number.isFinite(t) ? t : 0
}

function scopeMatches(lessonScope, targetPaths) {
  if (isWildcardScope(lessonScope)) return true
  if (targetPaths.length === 0) return false
  return lessonScope.some((g) => targetPaths.some((p) => patternsOverlap(g, p)))
}

// spec 066 R13: the selection of the brief, and the matching active rules the maximum count or the character limit left out.
function matchLessonsDetailed(mainRoot, { paths = [], max = MAX_INJECT, maxChars = MAX_INJECT_CHARS } = {}) {
  const rawPaths = Array.isArray(paths) ? paths : [paths]
  const targets = rawPaths.filter(isText).map((p) => normalizePattern(p)).filter(Boolean)
  const matching = readLessons(mainRoot)
    .filter((l) => l.status === 'active' && scopeMatches(l.scope, targets))
    .sort((a, b) => {
      const aWild = isWildcardScope(a.scope) ? 1 : 0
      const bWild = isWildcardScope(b.scope) ? 1 : 0
      if (aWild !== bWild) return aWild - bWild
      const hitsDiff = (b.hits || 1) - (a.hits || 1)
      if (hitsDiff !== 0) return hitsDiff
      const timeDiff = lessonEpoch(b) - lessonEpoch(a)
      if (timeDiff !== 0) return timeDiff
      return a.id.localeCompare(b.id)
    })

  const selected = []
  for (const lesson of matching) {
    if (selected.length >= max) break
    const next = [...selected, lesson]
    if (selected.length > 0 && lessonsSection(next).length > maxChars) break
    if (selected.length === 0 && lessonsSection(next).length > maxChars) break
    selected.push(lesson)
  }
  // The loop stops at the first rule that does not fit, so every rule after the selection is left out.
  return { selected, omitted: matching.slice(selected.length) }
}

function matchLessons(mainRoot, options = {}) {
  return matchLessonsDetailed(mainRoot, options).selected
}

// spec 066 R10 to R12: a proposal counts the distinct known jobs of one cause of an active row, never its hits, so a skill needs
// two jobs and an agents rule three. A row with no known job, or with hits but fewer known jobs than a skill needs, is
// unidentified: listed apart, with no destination.
function candidates(mainRoot, { skillHits = SKILL_PROMOTE_HITS, agentsHits = AGENTS_PROMOTE_HITS } = {}) {
  const active = readLessons(mainRoot).filter((l) => l.status === 'active')
  const proposed = active
    .filter((l) => jobCount(l) >= skillHits)
    .map((l) => ({ ...l, recommendedTarget: jobCount(l) >= agentsHits ? 'agents' : 'skill' }))
    .sort((a, b) => jobCount(b) - jobCount(a) || a.id.localeCompare(b.id))
  const unidentified = active
    .filter((l) => jobCount(l) === 0 || ((l.hits || 1) >= skillHits && jobCount(l) < skillHits))
    .sort((a, b) => (b.hits || 1) - (a.hits || 1) || a.id.localeCompare(b.id))
  return { candidates: proposed, unidentified }
}

function promoteLesson(mainRoot, { id, to, target, now = Date.now() } = {}) {
  return withLedger(mainRoot, () => {
    if (!isText(id) || !id.trim()) throw new Error('promote requires --id <id>')
    if (!PROMOTE_KINDS.includes(to)) throw new Error(`invalid --to target kind: ${to}`)
    if (!isText(target) || !target.trim()) throw new Error('promote requires --target <path>')
    const rows = readLessons(mainRoot)
    const idx = rows.findIndex((r) => r.id === id.trim())
    if (idx < 0) throw new Error(`lesson not found: ${id}`)
    const iso = new Date(now).toISOString()
    rows[idx] = {
      ...rows[idx],
      status: 'promoted',
      promotedTo: { kind: to, target: target.trim(), at: iso },
      updatedAt: iso,
    }
    writeLessons(mainRoot, rows)
    return rows[idx]
  })
}

// Appends one archive line per row that is about to change: the previous row whole, with the reason it leaves by (spec 066 R17).
// The archive is written before the ledger, so a row is never changed without its previous state on record. The line names the
// working copy whose ledger changed (spec 068 R8): the archive of the main checkout is shared by every copy.
const archiveLessonRow = (archiveRoot, before, reason, ledgerRoot) =>
  appendArchive(archiveRoot, { event: 'archive', kind: 'lesson', id: before.id, reason, before, ledger: fs.realpathSync(ledgerRoot) })

// The archive lives in the main checkout whatever worktree holds the ledger (spec 066 R17); outside a repository, in the root.
function mainCheckoutOf(root) {
  try {
    return repoPaths(root).mainRoot
  } catch {
    return root
  }
}

// `archiveRoot` is the main checkout of the ledger's root unless the caller names another.
function retireLesson(mainRoot, { id, reason = 'manual', now = Date.now(), archiveRoot = mainCheckoutOf(mainRoot) } = {}) {
  return withLedger(mainRoot, () => {
    if (!isText(id) || !id.trim()) throw new Error('retire requires --id <id>')
    const rows = readLessons(mainRoot)
    const idx = rows.findIndex((r) => r.id === id.trim())
    if (idx < 0) throw new Error(`lesson not found: ${id}`)
    const iso = new Date(now).toISOString()
    const before = rows[idx]
    rows[idx] = {
      ...before,
      status: 'retired',
      retiredReason: isText(reason) && reason.trim() ? reason.trim() : 'manual',
      updatedAt: iso,
    }
    archiveLessonRow(archiveRoot, before, rows[idx].retiredReason, mainRoot)
    writeLessons(mainRoot, rows)
    return rows[idx]
  })
}

function scopeExistsInRepo(mainRoot, repoFiles, scope) {
  if (isWildcardScope(scope)) return true
  return normalizeScope(scope).some((pattern) => {
    if (fs.existsSync(path.join(mainRoot, pattern))) return true
    return repoFiles.some((file) => matchesAny(file, [pattern]))
  })
}

function pruneLessons(mainRoot, { days = DEFAULT_STALE_DAYS, dryRun = false, now = Date.now(), archiveRoot = mainCheckoutOf(mainRoot) } = {}) {
  return withLedger(mainRoot, () => {
    const rows = readLessons(mainRoot)
    const ls = git(['ls-files'], mainRoot, { allowFail: true })
    const repoFiles = ls.status === 0 && ls.stdout ? ls.stdout.split('\n').filter(Boolean) : []
    const cutoffMs = now - days * DAY_MS
    const iso = new Date(now).toISOString()

    // Each retired row keeps its previous state, archived before the write; a dry run archives and writes nothing (spec 066 R17).
    const retired = []
    const retire = (row, retiredReason) => {
      const updated = { ...row, status: 'retired', retiredReason, updatedAt: iso }
      retired.push({ before: row, after: updated })
      return updated
    }
    let kept = 0
    const nextRows = rows.map((row) => {
      if (row.status !== 'active') return row
      if (repoFiles.length > 0 && !scopeExistsInRepo(mainRoot, repoFiles, row.scope)) return retire(row, 'dead-scope')
      if ((row.hits || 1) <= 1 && lessonEpoch(row) > 0 && lessonEpoch(row) < cutoffMs) return retire(row, 'stale')
      kept++
      return row
    })

    if (!dryRun && retired.length > 0) {
      for (const { before, after } of retired) archiveLessonRow(archiveRoot, before, after.retiredReason, mainRoot)
      writeLessons(mainRoot, nextRows)
    }
    return { pruned: retired.map(({ after }) => after), kept, dryRun }
  })
}

// The archive entry of the id that belongs to this working copy (spec 068 R8): the last one whose ledger is `ledger`. Only when no entry
// of the id names a ledger (data from before 1.0.0) is the last entry without one used. An entry of another copy is never used.
function archiveEntryOf(entries, ledger) {
  const hasLedger = entries.some((entry) => isText(entry.ledger))
  const own = entries.filter((entry) => (hasLedger ? entry.ledger === ledger : !isText(entry.ledger)))
  return own[own.length - 1]
}

// Gives back what an archive entry holds (spec 066 R17). A finding returns its original pending lines to the list, unless its id is
// already there; a lesson returns its previous row to the ledger, in the place of the row now there or added when absent. The entry
// restored is the one of this working copy (spec 068 R8), and the restore is itself appended to the archive. A row it replaces is
// archived first as `restored-over`, so the replaced version stays recoverable. A restore that changes nothing records nothing
// and answers `unchanged: true`.
function restoreArchived(mainRoot, ledgerRoot, id) {
  const ledger = fs.realpathSync(ledgerRoot)
  const entries = readArchive(mainRoot).filter((r) => r.event === 'archive' && r.id === id)
  const entry = archiveEntryOf(entries, ledger)
  if (!entry) throw new Error(`no archive entry for id: ${id}`)
  if (entry.kind === 'finding') {
    const lines = (Array.isArray(entry.before) ? entry.before : [entry.before]).filter(isPendingEntry)
    if (lines.length === 0) throw new Error(`archive entry for ${id} holds no pending line`)
    const list = pendingPath(mainRoot)
    const added = withLock(list, () => {
      if (findingsOf(readEntries(list, isPendingEntry)).some((finding) => finding.id === id)) return false
      appendLines(list, lines)
      return true
    })
    if (added) appendArchive(mainRoot, { event: 'restore', id })
    return { restored: { id, kind: 'finding' }, ...(added ? {} : { unchanged: true }) }
  }
  if (entry.kind === 'lesson') {
    const before = entry.before
    if (!isObject(before) || before.id !== id) throw new Error(`archive entry for ${id} holds no lesson row`)
    const changed = withLedger(ledgerRoot, () => {
      const rows = readLessons(ledgerRoot)
      const idx = rows.findIndex((r) => r.id === id)
      if (idx >= 0) {
        if (isDeepStrictEqual(rows[idx], before)) return false
        archiveLessonRow(mainRoot, rows[idx], 'restored-over', ledgerRoot)
        rows[idx] = before
      } else {
        rows.push(before)
      }
      writeLessons(ledgerRoot, rows)
      return true
    })
    if (changed) appendArchive(mainRoot, { event: 'restore', id })
    return { restored: { id, kind: 'lesson' }, ...(changed ? {} : { unchanged: true }) }
  }
  throw new Error(`archive entry for ${id} has an unknown kind: ${entry.kind}`)
}

// The startup line (spec 058, spec 061 R6): the pending findings of the main checkout and the promotion candidates of
// ledgerRoot, the worktree the session starts in. It reads only; a leftover copy is counted by no notice (S5).
function startupNotice(mainRoot, { spanish = false, ledgerRoot = mainRoot } = {}) {
  // The notice counts cases, not findings (spec 066 R18); the roots are read only when something is pending.
  const findings = pendingFindings(mainRoot)
  const cases = findings.length > 0 ? groupFindings(findings, mainRoot, worktreeRoots(mainRoot)).length : 0
  // Only the proposals count (spec 066 R12): an unidentified row never raises the notice.
  const promo = candidates(ledgerRoot).candidates
  if (cases === 0 && promo.length === 0) return ''
  const parts = []
  if (cases > 0) {
    parts.push(
      spanish
        ? `${cases} hallazgo(s) pendiente(s) en .aether/lessons-pending.jsonl (aether-lessons pending)`
        : `${cases} pending ruling(s) in .aether/lessons-pending.jsonl (aether-lessons pending)`,
    )
  }
  if (promo.length > 0) {
    parts.push(
      spanish
        ? `${promo.length} lección(es) lista(s) para promover (aether-lessons candidates)`
        : `${promo.length} lesson(s) ready to promote (aether-lessons candidates)`,
    )
  }
  return `Aether lessons: ${parts.join('; ')}.`
}

function parseCli(argv, booleanFlags = []) {
  const opts = { multi: new Map(), single: new Map(), flags: new Set() }
  const multiNames = new Set(['--scope', '--evidence', '--path', '--keep', '--drop', '--job'])
  const boolSet = new Set(booleanFlags)
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(USAGE)
    if (boolSet.has(token)) {
      opts.flags.add(token)
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(USAGE)
    if (multiNames.has(token)) {
      if (!opts.multi.has(token)) opts.multi.set(token, [])
      opts.multi.get(token).push(next)
    } else {
      opts.single.set(token, next)
    }
    i++
  }
  return opts
}

function parsePositiveCount(raw, flag) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid ${flag}: ${raw}`)
  return n
}

const stringList = (list) => (Array.isArray(list) ? list.filter((key) => typeof key === 'string') : [])

// The keys of a case's events: the newer ones, and apart the released ones, which may name a mix of causes (#392).
function keysOfEvents(events) {
  const keys = new Set()
  const released = new Set()
  for (const event of events) {
    for (const key of stringList(event.keys)) (isNewer(event) ? keys : released).add(key)
    for (const key of stringList(event.releasedKeys)) released.add(key)
  }
  return { keys: [...keys], released: [...released] }
}

// The case of an id when the pending list or the case file knows it (spec 066 R7 to R9): its current id, its findings still
// pending, its keys (from them and from its events), the released keys of a settled case, the keys a merge of it names, and
// its state. An id that a merge or the newer fingerprint replaced names the case that took it over (#392). Null if unknown.
function lookupCase(mainRoot, id) {
  const roots = worktreeRoots(mainRoot)
  const findings = pendingFindings(mainRoot)
  const events = readCaseEvents(mainRoot)
  const { cases, meta } = groupWithMeta(findings, events, { roots })
  let current = cases.find((c) => c.id === id) || null
  if (current === null) {
    const held = events.filter((event) => event.case === id)
    const named = cases.filter((c) => {
      const { aliases, released, since } = meta.get(c.id)
      if (aliases.has(id)) return true
      // A released id names the case that holds its findings: a cause mixed with it later does not take its history over.
      return released.has(id) && (held.length === 0 || eventsOfCase(held, c.id, { released: new Set([id]), since }).length > 0)
    })
    if (named.length > 1) throw new Error(`case id ${id} now names several cases: ${named.map((c) => c.id).join(', ')}`)
    current = named[0] ?? null
  }
  if (current === null) {
    const own = eventsOfCase(events, id, { aliases: aliasesOf(events, id) })
    if (own.length === 0) return null
    const { keys, released } = keysOfEvents(own)
    // Only its released keys identify a case settled before the newer fingerprint.
    return { id, splitOnly: false, keys, releasedKeys: released, mergeKeys: [...new Set([...keys, ...released])], state: caseState(own, id), findings: [] }
  }
  const info = meta.get(current.id)
  const byId = new Map(findings.map((finding) => [finding.id, finding]))
  const own = eventsOfCase(events, current.id, info)
  // Its pending findings give the newer keys of the case, so the released ones are not carried forward.
  const keys = [...new Set([...info.keys, ...keysOfEvents(own).keys])]
  return {
    id: current.id,
    splitOnly: info.splitOnly,
    keys,
    releasedKeys: [],
    // A split finding is named by itself, so a merge of its case leaves the cause it came from alone.
    mergeKeys: info.splitOnly ? current.findings.map((fid) => `split:${fid}`) : keys,
    state: caseState(own, current.id, current.findings.map((fid) => byId.get(fid))),
    findings: current.findings,
  }
}

// Splits the arguments of a case verb: positional ids, and the value flags it names (spec 066 R7). Anything else is usage.
function parseCaseArgs(args, valueFlags) {
  const positional = []
  const single = new Map()
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const value = args[i + 1]
    if (!valueFlags.includes(token) || value === undefined || value.startsWith('--') || single.has(token)) throw new Error(USAGE)
    single.set(token, value)
    i++
  }
  return { positional, single }
}

// The case verbs (spec 066 R5, R7 to R9). They only append to the case file: none writes the ledger or runs a process beyond
// the worktree listing that names the roots.
function caseCommand(mainRoot, rest) {
  const [verb, ...args] = rest
  const valueFlags = verb === 'link' ? ['--issue'] : verb === 'close' ? ['--as'] : []
  const { positional, single } = parseCaseArgs(args, valueFlags)
  const unknownCase = (id) => new Error(`unknown case id: ${id}`)
  const caseIdArg = () => {
    if (positional.length !== 1 || !positional[0].startsWith('cas-')) throw new Error(USAGE)
    return positional[0]
  }

  if (verb === 'merge') {
    if (positional.length === 0 || positional.some((id) => !id.startsWith('cas-'))) throw new Error(USAGE)
    const looked = positional.map((id) => {
      const found = lookupCase(mainRoot, id)
      if (found === null) throw unknownCase(id)
      return found
    })
    appendCaseEvent(mainRoot, { event: 'merge', keys: [...new Set(looked.flatMap((found) => found.mergeKeys))], cases: looked.map((found) => found.id) })
    return { merged: positional }
  }
  if (verb === 'split') {
    if (positional.length !== 1 || !positional[0].startsWith('pen-')) throw new Error(USAGE)
    if (!pendingFindings(mainRoot).some((finding) => finding.id === positional[0])) {
      throw new Error(`unknown finding id: ${positional[0]}`)
    }
    appendCaseEvent(mainRoot, { event: 'split', finding: positional[0] })
    return { split: positional[0] }
  }
  if (verb === 'link') {
    const id = caseIdArg()
    if (!single.has('--issue')) throw new Error(USAGE)
    let issue
    try {
      issue = parseIssue(single.get('--issue'))
    } catch {
      throw new Error(USAGE)
    }
    const found = lookupCase(mainRoot, id)
    if (found === null) throw unknownCase(id)
    appendCaseEvent(mainRoot, { event: 'link', case: found.id, issue })
    return { linked: { case: found.id, issue } }
  }
  if (verb === 'close') {
    const id = caseIdArg()
    const as = single.get('--as') ?? 'corrected'
    if (!['corrected', 'dismissed'].includes(as)) throw new Error(USAGE)
    const found = lookupCase(mainRoot, id)
    if (found === null) throw unknownCase(id)
    appendCaseEvent(mainRoot, { event: 'close', case: found.id, as })
    return { closed: { case: found.id, as } }
  }
  if (verb === 'show') {
    const id = caseIdArg()
    const found = lookupCase(mainRoot, id)
    if (found === null) throw unknownCase(id)
    const { id: caseId, rule, incident, issue } = found.state
    return { case: { id: caseId, rule, incident, issue, findings: found.findings } }
  }
  throw new Error(USAGE)
}

// spec 066 R5: records a rule for a case and appends a rule event to the case file. The event names the keys of the case, and
// once none of its mentions is pending also the cause of the rule recorded. An unknown case writes nothing.
function recordRuleForCase(mainRoot, ledgerRoot, caseId, options) {
  const found = lookupCase(mainRoot, caseId)
  if (found === null) throw new Error(`unknown case id: ${caseId}`)
  const result = recordLesson(ledgerRoot, { ...options, group: found.splitOnly ? found.id : '' })
  const { scope, rule } = result.lesson
  const keys = found.findings.length > 0 ? found.keys : [...new Set([...found.keys, causeKey({ scope, rule }, { roots: worktreeRoots(mainRoot) })])]
  const released = found.releasedKeys.length > 0 ? { releasedKeys: found.releasedKeys } : {}
  appendCaseEvent(mainRoot, { event: 'rule', case: found.id, keys, ...released, lesson: result.lesson.id })
  return result
}

function dispatch(sub, rest, { mainRoot, ledgerRoot }, env) {
  if (sub === 'record') {
    const opts = parseCli(rest)
    const rule = opts.single.get('--rule')
    if (!rule) throw new Error(USAGE)
    const jobs = opts.multi.get('--job')
    const options = {
      rule,
      scope: opts.multi.get('--scope') || ['*'],
      cause: opts.single.get('--cause') || 'manual',
      evidence: opts.multi.get('--evidence') || [],
      id: opts.single.get('--id') || null,
      harness: opts.single.get('--harness') || currentHarness(env),
      jobs: jobs ? jobs.map(parseJob) : null,
    }
    const caseId = opts.single.get('--case')
    if (caseId === undefined) return recordLesson(ledgerRoot, options)
    if (!caseId.startsWith('cas-')) throw new Error(USAGE)
    return recordRuleForCase(mainRoot, ledgerRoot, caseId, options)
  }
  if (sub === 'list') {
    const opts = parseCli(rest)
    const status = opts.single.get('--status') || 'all'
    if (!VALID_STATUSES.includes(status)) throw new Error(USAGE)
    const all = readLessons(ledgerRoot)
    const lessons = status === 'all' ? all : all.filter((l) => l.status === status)
    return { lessons }
  }
  if (sub === 'match') {
    const opts = parseCli(rest)
    const maxRaw = opts.single.get('--max')
    const max = maxRaw === undefined ? MAX_INJECT : parsePositiveCount(maxRaw, '--max')
    const matched = matchLessons(ledgerRoot, { paths: opts.multi.get('--path') || [], max })
    return { lessons: matched, section: lessonsSection(matched) }
  }
  if (sub === 'candidates') {
    parseCli(rest)
    return candidates(ledgerRoot)
  }
  if (sub === 'promote') {
    const opts = parseCli(rest)
    const id = opts.single.get('--id')
    const to = opts.single.get('--to')
    const target = opts.single.get('--target')
    if (!id || !PROMOTE_KINDS.includes(to) || !target) throw new Error(USAGE)
    return { promoted: promoteLesson(ledgerRoot, { id, to, target }) }
  }
  if (sub === 'retire') {
    const opts = parseCli(rest)
    const id = opts.single.get('--id')
    if (!id) throw new Error(USAGE)
    return { retired: retireLesson(ledgerRoot, { id, reason: opts.single.get('--reason') || 'manual', archiveRoot: mainRoot }) }
  }
  if (sub === 'prune') {
    const opts = parseCli(rest, ['--dry-run'])
    const daysRaw = opts.single.get('--days')
    const days = daysRaw === undefined ? DEFAULT_STALE_DAYS : parsePositiveCount(daysRaw, '--days')
    return pruneLessons(ledgerRoot, { days, dryRun: opts.flags.has('--dry-run'), archiveRoot: mainRoot })
  }
  if (sub === 'restore') {
    const opts = parseCli(rest)
    const id = opts.single.get('--id')
    if (!id || !/^(pen|les)-/.test(id)) throw new Error(USAGE)
    return restoreArchived(mainRoot, ledgerRoot, id)
  }
  if (sub === 'pending') {
    parseCli(rest)
    // The issue and the recorded worktrees of a finding are kept in the list and not printed (spec 066 R7).
    return { pending: listPending(mainRoot).map(({ issue, roots, jobs, ...finding }) => finding) }
  }
  if (sub === 'ingest') {
    const opts = parseCli(rest)
    const from = opts.single.get('--from') || null
    const keep = opts.multi.get('--keep') || []
    const drop = opts.multi.get('--drop') || []
    // --from reads one file and leaves the shared list alone, so it takes no finding flag; an id under both flags is refused.
    if (from && (keep.length > 0 || drop.length > 0)) throw new Error(USAGE)
    if (keep.some((id) => drop.includes(id))) throw new Error(USAGE)
    return ingestPending(mainRoot, { from, ledgerRoot, keep, drop })
  }
  if (sub === 'case') return caseCommand(mainRoot, rest)
  if (sub === 'recurrences') {
    parseCli(rest)
    // spec 066 R13 to R16: reads only; the deliveries and the pending findings come from the main checkout, the rules from the ledger.
    const links = linkedRules(readCaseEvents(mainRoot))
    const recurrences = delivery.recurrences(delivery.readDeliveries(mainRoot), pendingFindings(mainRoot), readLessons(ledgerRoot), {
      links,
      roots: worktreeRoots(mainRoot),
    })
    return { recurrences }
  }
  throw new Error(USAGE)
}

const SUBCOMMANDS = ['record', 'list', 'match', 'candidates', 'promote', 'retire', 'prune', 'pending', 'ingest', 'case', 'restore', 'recurrences']

function main(argv, { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const sub = argv[0]
  if (!sub || !SUBCOMMANDS.includes(sub)) {
    stderr.write(`${USAGE}\n`)
    return 2
  }
  try {
    // The ledger is the worktree's own (spec 061 R4); the pending list is the main checkout's, shared by every worktree.
    let roots
    try {
      const paths = repoPaths(cwd)
      roots = { mainRoot: paths.mainRoot, ledgerRoot: paths.worktree }
    } catch {
      roots = { mainRoot: path.resolve(cwd), ledgerRoot: path.resolve(cwd) }
    }
    const result = dispatch(sub, argv.slice(1), roots, env)
    stdout.write(`${JSON.stringify(result)}\n`)
    return 0
  } catch (err) {
    if (err && err.message === USAGE) {
      stderr.write(`${USAGE}\n`)
      return 2
    }
    stderr.write(`${JSON.stringify({ ok: false, error: err ? err.message : String(err) })}\n`)
    return 1
  }
}

module.exports = {
  LESSONS_FILE,
  PENDING_FILE,
  SKILL_PROMOTE_HITS,
  AGENTS_PROMOTE_HITS,
  DEFAULT_STALE_DAYS,
  MAX_INJECT,
  MAX_INJECT_CHARS,
  PROMOTE_KINDS,
  USAGE,
  lessonsPath,
  pendingPath,
  normalizeRule,
  normalizeScope,
  lessonId,
  readLessons,
  readPending,
  pendingId,
  pendingFindings,
  listPending,
  recordLesson,
  capturePending,
  ingestPending,
  matchLessons,
  matchLessonsDetailed,
  lessonsSection,
  candidates,
  promoteLesson,
  retireLesson,
  pruneLessons,
  restoreArchived,
  startupNotice,
  main,
}
