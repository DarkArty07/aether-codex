'use strict'

// Speed, cost, quality, lanes and the RADAR figures of a swarm run (spec §10), from its run directory, the
// usage meter's files (usage/), the lane log (lanes/), and the saved result; and finalize, which records the
// run and removes what is left of it. Spend (aether-report --spend) reads usage/, lanes/, and the delegate log,
// and it no longer reads the old router journal.
// Family: none.

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { repoPaths } = require('./git.js')
const run = require('./run.js')
const { loadPrices, priceEntry } = require('./prices.js')
const { readAllLogs, quotaConsumed, laneTokens } = require('./lanes.js')
const { sweepRun } = require('./worktrees.js')
const { judge } = require('./baseline.js')
const { isSessionId, newestIn } = require('./spend.js')
const { timingsOf, quotaWaitOf, timingWallMs } = require('./run-timings.js')
const { archiveSpend, noteFailure, clearFailure } = require('./spend-archive.js')
const { skillsReport, readAutoRuns } = require('./skill-registry.js')
const { capturePending } = require('./lessons.js')

const TEST_TIMEOUT_MS = 15 * 60 * 1000
const DAY_MS = 24 * 3600 * 1000

const iso = (ms) => new Date(ms).toISOString()
const zeroTokens = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
const laneZeroTokens = () => ({ input: 0, output: 0, cacheRead: 0 })
const LANE_STATUSES = ['ok', 'failed', 'quota', 'violation', 'blocked']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// A rung is `<model> <effort>`; a bare model, as results saved before efforts were recorded name it, has no effort.
const modelOf = (rung) => rung.split(' ')[0]
const rankOf = (rung) => EFFORTS.indexOf(rung.split(' ')[1])
// One rung climbs from another when both name the same model and the later one has a higher effort.
const climbsFrom = (before, after) => modelOf(before) === modelOf(after) && rankOf(before) >= 0 && rankOf(after) > rankOf(before)

function readIfThere(file) {
  return fs.existsSync(file) ? run.readJson(file) : null
}

// Every usage session under <dataDir>/usage of every install (run.installDirs) written to at or after `since`, as
// { session, claudeCode, agents, entries }, with its parts merged in order. A session directory that more than one
// install holds is read from the first one that has it, the given install first, so a copy is not counted twice. A
// part that cannot be read is skipped, and so is a session with no entries.
function readUsage(dataDir, { since = 0 } = {}) {
  const sessions = new Map()
  const homes = new Set()
  for (const install of run.installDirs(dataDir)) {
    const root = path.join(install, 'usage')
    if (!fs.existsSync(root)) continue
    for (const session of fs.readdirSync(root)) {
      if (homes.has(session)) continue
      homes.add(session)
      const written = newestIn(path.join(root, session))
      if (written === null || written < since) continue
      let names
      try {
        names = fs.readdirSync(path.join(root, session))
      } catch {
        continue
      }
      const merged = { session, claudeCode: null, agents: {}, entries: [] }
      const parts = names.filter((name) => /^\d+\.json$/.test(name)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
      for (const name of parts) {
        let part
        try {
          part = run.readJson(path.join(root, session, name))
        } catch {
          continue
        }
        if (part.claudeCode) merged.claudeCode = part.claudeCode
        Object.assign(merged.agents, part.agents || {})
        if (Array.isArray(part.entries)) merged.entries.push(...part.entries)
      }
      if (merged.entries.length > 0) sessions.set(session, merged)
    }
  }
  return sessions
}

const typeOf = (usage, entry) => (entry.agent ? (usage.agents[entry.agent] || {}).type || 'agent' : 'main')
const isAether = (usage, entry) => /^aether:/.test(typeOf(usage, entry))
const within = (entry, start, end) => entry.t >= start && entry.t <= end

// The session that made the most aether agent requests in the window, then the most requests.
function pickSession(sessions, start, end) {
  let best = null
  let bestScore = [0, 0]
  for (const usage of sessions.values()) {
    const inside = usage.entries.filter((entry) => within(entry, start, end))
    const score = [inside.filter((entry) => isAether(usage, entry)).length, inside.length]
    if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      best = usage
      bestScore = score
    }
  }
  return best
}

// The run's session, resolved once (R33): the session that launched it, named by state.json, when it has usage in the
// window of the run; otherwise the session pickSession gives. The report carries it, and the record too (recordSessionOf).
function runSession(sessions, launching, start, end) {
  const named = launching ? sessions.get(launching) : undefined
  if (named && named.entries.some((entry) => within(entry, start, end))) return named
  return pickSession(sessions, start, end)
}

// The session of the run's record (R33): the one the report used, so the record and the report carry one id, also
// when the launching session of state.json has no usage in the run's window and pickSession names another (the plan
// of spec 054 R33, which amends spec 041 C4 there). The launching session stays only when the report found no session
// at all, since then there is no other id; a run whose state.json names none stays null (R8).
function recordSessionOf(launching, reported) {
  if (!launching) return null
  return reported || launching
}

// The session that launched the run, from its state.json, or null when there is none or it cannot be read.
function launchingSessionOf(dir) {
  try {
    const state = readIfThere(path.join(dir, 'state.json'))
    return state && typeof state.session === 'string' && state.session !== '' ? state.session : null
  } catch {
    return null
  }
}

// From the start of the first request to the end of the last.
function span(entries) {
  if (entries.length === 0) return null
  let start = Infinity
  let end = -Infinity
  for (const entry of entries) {
    start = Math.min(start, entry.t - (entry.ms || 0))
    end = Math.max(end, entry.t)
  }
  return { start: iso(start), end: iso(end), ms: end - start }
}

function addTokens(into, entry) {
  for (const key of Object.keys(into)) into[key] += entry[key] || 0
}

function summarize(usage, entries, prices) {
  const total = { usd: 0, requests: 0, tokens: zeroTokens(), byModel: {}, byRole: {}, byEffort: {}, unpriced: [] }
  for (const entry of entries) {
    const model = entry.model || 'unknown'
    const role = typeOf(usage, entry)
    const byModel = (total.byModel[model] ||= { usd: 0, requests: 0, tokens: zeroTokens() })
    const byRole = (total.byRole[role] ||= { usd: 0, requests: 0 })
    const byEffort = (total.byEffort[`${role} ${model} ${entry.effort || 'unknown'}`] ||= { usd: 0, requests: 0, outputTokens: 0, ms: 0 })
    total.requests++
    byModel.requests++
    byRole.requests++
    byEffort.requests++
    byEffort.outputTokens += entry.output || 0
    byEffort.ms += entry.ms || 0
    addTokens(total.tokens, entry)
    addTokens(byModel.tokens, entry)
    const usd = priceEntry(entry, prices)
    if (usd === null) {
      if (!total.unpriced.includes(model)) total.unpriced.push(model)
      continue
    }
    total.usd += usd
    byModel.usd += usd
    byRole.usd += usd
    byEffort.usd += usd
  }
  return total
}

// One item per agent that made requests in the window, the main session as agent null, in the order
// of each one's first request. Its model and effort list the distinct values its requests named.
function agentsOf(usage, entries, prices) {
  const byAgent = new Map()
  for (const entry of entries) {
    const agent = entry.agent || null
    if (!byAgent.has(agent)) {
      const info = agent ? usage.agents[agent] || {} : {}
      byAgent.set(agent, {
        agent,
        type: typeOf(usage, entry),
        label: info.description || null,
        models: new Set(),
        efforts: new Set(),
        requests: 0,
        usd: 0,
        outputTokens: 0,
        ms: 0,
      })
    }
    const item = byAgent.get(agent)
    if (entry.model) item.models.add(entry.model)
    if (entry.effort) item.efforts.add(entry.effort)
    item.requests++
    item.outputTokens += entry.output || 0
    item.ms += entry.ms || 0
    item.usd += priceEntry(entry, prices) || 0
  }
  const joined = (values) => (values.size > 0 ? [...values].join(', ') : null)
  return [...byAgent.values()].map(({ agent, type, label, models, efforts, requests, usd, outputTokens, ms }) => ({
    agent,
    type,
    label,
    model: joined(models),
    effort: joined(efforts),
    requests,
    usd,
    outputTokens,
    ms,
  }))
}

// The fates of the final-review findings, from aether-report finding (R22): findings.json of the run directory, one entry
// per finding with a fate. `review` numbers the done final reviews of the run from 1, `finding` is the position from 1,
// and `reviews` is how many done reviews there were when the fate was written.
const FATES = ['fixed', 'deferred', 'discarded']
const BLOCKING = ['critical', 'important']

const readFates = (dir) => readIfThere(path.join(dir, 'findings.json')) || []
const fateOf = (fates, review, finding) => fates.find((entry) => entry.review === review && entry.finding === finding)

// The final reviews that ran (status done), oldest first: a deferred or failed launch did not run one.
function doneReviewsOf(results) {
  return results.filter((result) => result.finalReview && result.finalReview.status === 'done').map((result) => result.finalReview)
}

// One line per finding of every review that ran (R23): its review, severity, title and fate, with the issue of a deferred
// fate and the reason of a discarded one, since findings.json goes with the run directory. A minor finding with no fate is
// deferred, with no issue, as the swarm defers minors; a critical or important one with no fate has a null fate, and
// finalize refuses it.
function dispositionsOf(reviews, fates) {
  const lines = []
  reviews.forEach((review, i) =>
    (review.findings || []).forEach((item, j) => {
      const entry = fateOf(fates, i + 1, j + 1)
      const fate = entry ? entry.fate : item.severity === 'minor' ? 'deferred' : null
      const line = { review: i + 1, severity: item.severity, title: item.title, fate }
      if (entry && entry.fate === 'deferred' && entry.issue !== undefined) line.issue = entry.issue
      if (entry && entry.fate === 'discarded' && entry.reason !== undefined) line.reason = entry.reason
      lines.push(line)
    }),
  )
  return lines
}

// Why finalize refuses the run, or null (R22): the last final review that ran has a critical or important finding with no
// fate, or a critical or important finding was fixed and no final review ran after the fix. A fix carries the done reviews
// there were when it was written, so a fix whose count is the latest review's has no review after it.
function finalReviewGap(reviews, fates) {
  const k = reviews.length
  if (k === 0) return null
  for (const [j, item] of (reviews[k - 1].findings || []).entries()) {
    if (BLOCKING.includes(item.severity) && !fateOf(fates, k, j + 1)) {
      return `final review ${k} has ${item.severity} finding ${j + 1} with no fate: "${item.title}". Record its fate with aether-report finding --run <id> --finding ${j + 1} --fate fixed|deferred|discarded`
    }
  }
  const severityOf = (entry) => ((reviews[entry.review - 1] || {}).findings || [])[entry.finding - 1]?.severity
  const unanswered = fates.find((entry) => entry.fate === 'fixed' && entry.reviews === k && BLOCKING.includes(severityOf(entry)))
  if (unanswered) {
    return `finding ${unanswered.finding} of final review ${unanswered.review} was fixed, and no final review ran after the fix: launch the run again with review set to true`
  }
  return null
}

// Why the session's autonomous run stopped at a ceiling, or null: an open run of this session at its time or cost
// ceiling, or a run the session ended at its ceiling. A quota pause is not a stop (R30: the run resumes by itself),
// so it returns null here and finalize refuses (R22; see quotaPausedRun). autonomy.js requires this file, so the
// caller hands the autonomy module in (finalize's `autonomy` option) and this file never requires it: the two do not
// close a cycle.
const STOP_PHRASE = { time: 'stopped at its time ceiling', cost: 'stopped at its spend ceiling', ceiling: 'stopped at its ceiling' }

function autonomousStop(autonomy, mainRoot, session, dataDir, runStart) {
  if (!autonomy || !session) return null
  const open = autonomy.status(mainRoot, { session, dataDir })
  if (open.open && !open.foreign && open.selected !== false) {
    return open.stop === 'time' || open.stop === 'cost' ? open.stop : null
  }
  const root = autonomy.autonomyDir(mainRoot)
  if (!fs.existsSync(root)) return null
  const ended = fs.readdirSync(root).some((id) => {
    const runFile = readIfThere(path.join(root, id, 'run.json'))
    if (!runFile || runFile.outcome !== 'ceiling' || !autonomy.runSessions(runFile).has(session)) return false
    const endedAt = runFile.ended ? Date.parse(runFile.ended) : NaN
    return Number.isFinite(endedAt) && endedAt >= runStart
  })
  return ended ? 'ceiling' : null
}

// Whether the session's own open autonomous run is in a quota pause (R30): finalize then refuses and says to finalize
// after the run resumes, instead of recording a stop that would sweep the run.
function quotaPausedRun(autonomy, mainRoot, session, dataDir) {
  if (!autonomy || !session) return false
  const open = autonomy.status(mainRoot, { session, dataDir })
  return Boolean(open.open && !open.foreign && open.stop === 'quota')
}

function countFindings(findings) {
  const counts = { critical: 0, important: 0, minor: 0 }
  for (const finding of findings || []) if (finding && finding.severity in counts) counts[finding.severity]++
  return counts
}

// The saved results of every launch, oldest first: result-1.json, result-2.json, ..., result.json.
function readResults(dir) {
  const archived = fs
    .readdirSync(dir)
    .map((name) => /^result-(\d+)\.json$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map((m) => run.readJson(path.join(dir, m[0])))
  const latest = readIfThere(path.join(dir, 'result.json'))
  return latest ? [...archived, latest] : archived
}

// A question the owner must answer: a string that is not blank.
const isQuestion = (question) => typeof question === 'string' && question.trim() !== ''

// The ladder summary of a run across its launches: first-try approvals, rungs, rises, gate rejections,
// filled retries and the units. Null when no unit of any launch brings a ladder block.
function ladderOf(results) {
  const hasAny = results.some((result) => (result.units || []).some((unit) => unit && unit.ladder && typeof unit.ladder === 'object'))
  if (!hasAny) return null

  const unitLadder = new Map()
  const lastStatus = new Map()
  for (const result of results) {
    for (const unit of result.units || []) {
      if (!unit || !unit.id) continue
      lastStatus.set(unit.id, unit.status)
      let item = unitLadder.get(unit.id)
      if (!item) {
        item = {
          id: unit.id,
          steps: [],
          lastFirstTry: false,
          rises: { failed: 0, infeasible: 0 },
          gateRejections: 0,
          filled: 0,
        }
        unitLadder.set(unit.id, item)
      }
      const b = unit.ladder
      if (b && typeof b === 'object') {
        if (Array.isArray(b.steps)) {
          for (const s of b.steps) {
            if (typeof s === 'string' && !item.steps.includes(s)) item.steps.push(s)
          }
        }
        if ('firstTry' in b) item.lastFirstTry = Boolean(b.firstTry)
        item.gateRejections += typeof b.gateRejections === 'number' ? b.gateRejections : 0
        item.filled += typeof b.filled === 'number' ? b.filled : 0
        if (b.rises && typeof b.rises === 'object') {
          item.rises.failed += typeof b.rises.failed === 'number' ? b.rises.failed : 0
          item.rises.infeasible += typeof b.rises.infeasible === 'number' ? b.rises.infeasible : 0
        }
      }
    }
  }

  const unitList = []
  for (const item of unitLadder.values()) {
    const isMerged = lastStatus.get(item.id) === 'merged'
    const firstTry = isMerged && Boolean(item.lastFirstTry)
    unitList.push({
      id: item.id,
      steps: item.steps,
      firstTry,
      rises: { ...item.rises },
      gateRejections: item.gateRejections,
      filled: item.filled,
    })
  }

  return {
    firstTry: unitList.filter((u) => u.firstTry).length,
    rises: {
      failed: unitList.reduce((sum, u) => sum + u.rises.failed, 0),
      infeasible: unitList.reduce((sum, u) => sum + u.rises.infeasible, 0),
    },
    gateRejections: unitList.reduce((sum, u) => sum + u.gateRejections, 0),
    filled: unitList.reduce((sum, u) => sum + u.filled, 0),
    units: unitList,
  }
}

// Unit outcomes, escalations, climbs, questions, every supervisor finding and the final reviews, over every launch.
// A unit's latest launch gives its status and its question; attempts and findings add up across launches. A unit counts
// as escalated when a launch moved it to another model or a relaunch started it on another model, and
// as climbed when a launch raised its effort on one model.
// The latest launch's review is the run's. A `deferred` review did not run: it is not a failure, and its reason
// is kept. A later launch whose review ran replaces it. Only a review whose status is `done` counts as a review.
// `adopted` maps a task to the Lead's record of integrating it by hand (aether-wt adopt). A unit the swarm merged
// is not counted as adopted; any other counts as integrated, and as the swarm's status no longer.
// `fixedUnits` lists the units the Lead fixed in flight (their `fixedByLead` commit and reason): the latest
// launch that names a unit sets its entry, in order of appearance, and a later launch that names the unit
// without a fix clears it, so a unit fixed on launch 1 and blocked without a fix on launch 2 has no entry.
// A fixed unit the swarm merged counts as merged (and integrated); its entry also names the widened files.
// The final review lists the dispositions of the findings of every review that ran, once there are any (R23).
function qualityOf(results, adopted = {}, fates = []) {
  if (results.length === 0) {
    const unknown = ['launches', 'units', 'merged', 'adopted', 'integrated', 'adoptedUnits', 'blocked', 'questions', 'skipped', 'notRun', 'escalated', 'climbed', 'attempts', 'agents', 'findings', 'finalReview']
    return Object.fromEntries(unknown.map((key) => [key, null]))
  }
  const units = new Map()
  const fixedUnits = new Map()
  const reviewFindings = []
  let agents = null
  let review = null
  const doneReviews = []
  for (const result of results) {
    for (const unit of result.units || []) {
      if (unit && unit.fixedByLead && typeof unit.fixedByLead === 'object') {
        const entry = { id: unit.id, commit: unit.fixedByLead.commit, reason: unit.fixedByLead.reason }
        if (unit.fixedByLead.widened !== undefined) entry.widened = unit.fixedByLead.widened
        fixedUnits.set(unit.id, entry)
      } else if (unit && unit.id !== undefined) {
        fixedUnits.delete(unit.id)
      }
      const before = units.get(unit.id)
      const tiers = unit.tiers || []
      const models = tiers.map(modelOf)
      units.set(unit.id, {
        status: unit.status,
        question: unit.question,
        firstModel: (before && before.firstModel) || models[0],
        escalated: Boolean(before && before.escalated) || new Set(models).size > 1 || Boolean(before && before.firstModel && models[0] && models[0] !== before.firstModel),
        climbed: Boolean(before && before.climbed) || tiers.some((rung, i) => i > 0 && climbsFrom(tiers[i - 1], rung)),
        attempts: (before ? before.attempts : 0) + (unit.attempts || 0),
        findings: [...(before ? before.findings : []), ...(unit.rounds || []).flatMap((round) => round.findings || [])],
      })
    }
    if (result.agents) agents = (agents || 0) + (result.agents.total || 0)
    if (result.finalReview) {
      review = result.finalReview
      if (result.finalReview.status === 'done') doneReviews.push(result.finalReview)
      reviewFindings.push(...(result.finalReview.findings || []))
    }
  }
  const adoptedUnits = []
  for (const [id, record] of Object.entries(adopted || {})) {
    const unit = units.get(id) || { status: null, question: null, firstModel: undefined, escalated: false, climbed: false, attempts: 0, findings: [] }
    if (unit.status === 'merged' || !record || typeof record !== 'object') continue
    adoptedUnits.push({ id, commit: record.commit, reason: record.reason, was: unit.status || 'not-run' })
    units.set(id, { ...unit, status: 'adopted', question: null })
  }
  const all = [...units.values()]
  const count = (status) => all.filter((unit) => unit.status === status).length
  const dispositions = dispositionsOf(doneReviews, fates)
  return {
    launches: results.length,
    units: all.length,
    merged: count('merged'),
    adopted: count('adopted'),
    integrated: count('merged') + count('adopted'),
    adoptedUnits,
    ...(fixedUnits.size > 0 ? { fixedUnits: [...fixedUnits.values()] } : {}),
    blocked: count('blocked'),
    questions: all.filter((unit) => unit.status === 'blocked' && isQuestion(unit.question)).length,
    skipped: count('skipped'),
    notRun: count('not-run'),
    escalated: all.filter((unit) => unit.escalated).length,
    climbed: all.filter((unit) => unit.climbed).length,
    attempts: all.reduce((sum, unit) => sum + unit.attempts, 0),
    agents,
    findings: countFindings(all.flatMap((unit) => unit.findings)),
    finalReview: review
      ? {
          status: review.status,
          verdict: review.verdict || null,
          findings: countFindings(reviewFindings),
          reviews: doneReviews.length,
          ...(review.status === 'deferred' ? { reason: review.reason || null } : {}),
          ...(dispositions.length > 0 ? { dispositions } : {}),
        }
      : null,
  }
}

const splitLog = (entries) => ({
  calls: entries.filter((entry) => entry.kind === 'call'),
  readings: entries.filter((entry) => entry.kind === 'reading'),
  choices: entries.filter((entry) => entry.kind === 'choice'),
  tooks: entries.filter((entry) => entry.kind === 'took'),
})

// What each call chose, one item per call in the order of its first choice: the reference pair and the points it
// asked for, the pair that took it (null when none did) and why, who took it and how long after the first choice
// (null while no `took` is logged), and the candidates. A call whose pick was repeated keeps its last choice. A
// choice written in the old shape (a tier, candidates with a state) has no reference or points: they are null.
function choicesOf(choices, tooks) {
  const byCall = new Map()
  for (const entry of [...choices].sort((a, b) => a.time - b.time)) {
    const item = byCall.get(entry.call)
    byCall.set(entry.call, { first: item ? item.first : entry.time, last: entry })
  }
  const tookOf = new Map()
  for (const took of [...tooks].sort((a, b) => a.time - b.time)) tookOf.set(took.call, took)
  return [...byCall.entries()].map(([call, { first, last }]) => {
    const took = tookOf.get(call)
    return {
      call,
      role: last.role,
      reference: last.reference ?? null,
      requested: last.requested ?? null,
      picked: last.picked ?? null,
      by: took ? took.by : null,
      cause: took ? took.cause : null,
      reason: last.reason,
      ms: took ? took.time - first : null,
      candidates: last.candidates,
    }
  })
}

// How much of the run's work left Claude: one call per `took`, those not taken by the native agent being external.
function workOf(tooks) {
  const external = tooks.filter((took) => took.by !== 'native').length
  return { calls: tooks.length, external, native: tooks.length - external, externalShare: tooks.length === 0 ? null : external / tooks.length }
}

// What each harness's quota windows consumed in the run: the sum, per window, over the groups its calls used.
// A call that names no harness belongs to no harness.
function quotaByHarness(summary, calls) {
  const groupsOf = {}
  for (const call of calls) {
    if (!call.harness) continue
    ;(groupsOf[call.harness] ||= new Set()).add(call.group)
  }
  const out = {}
  for (const [harness, groups] of Object.entries(groupsOf)) {
    const windows = (out[harness] = {})
    for (const group of groups) {
      for (const [name, used] of Object.entries((summary.groups[group] || {}).quota || {})) {
        const total = (windows[name] ||= { consumed: 0, resets: 0 })
        total.consumed += used.consumed
        total.resets += used.resets
      }
    }
  }
  return out
}

// A lane call's dollars at list price. A model with no price counts $0, and is noted once.
function laneDollars(call, tokens, prices, notes) {
  const usd = priceEntry({ model: call.model, ...tokens, agent: 'lane' }, prices)
  if (usd !== null) return usd
  const note = `no price for lane model ${call.model}`
  if (!notes.includes(note)) notes.push(note)
  return 0
}

// A group's quota readings: each reading's own, and each call's before and after the call. quotaConsumed sorts them.
// A point keeps whether its reading read the share as 0% used.
function groupReadings(group, calls, readings) {
  const points = []
  const add = (time, quota) => {
    if (quota && quota.windows) points.push({ time, windows: quota.windows, usedPercentAbsent: Boolean(quota.usedPercentAbsent) })
  }
  for (const reading of readings) add(reading.time, reading.groups && reading.groups[group])
  for (const call of calls) {
    if (call.group !== group) continue
    add(call.startedAt, call.quotaBefore)
    add(call.time, call.quotaAfter)
  }
  return points
}

// A group's balance from its quota points, in time order: each window's first and last remaining, the latest
// reading's latest reset that reads as a date, and whether the latest reading read its share as 0% used. Null without a reading.
// A window that is not an object is skipped, as quotaConsumed does, and an unknown reading (no windows) is not the latest:
// the reset and the 0%-used flag come from the latest reading that still has a window, like the balance at the end.
function balanceOf(points) {
  if (points.length === 0) return null
  const sorted = [...points].sort((a, b) => a.time - b.time)
  const windowsOf = (point) => Object.entries(point.windows).filter(([, window]) => window)
  const start = {}
  const end = {}
  for (const point of sorted) {
    for (const [name, window] of windowsOf(point)) {
      if (!Object.hasOwn(start, name)) start[name] = window.remaining
      end[name] = { remaining: window.remaining, resetsAt: window.resetsAt }
    }
  }
  const latest = sorted.findLast((point) => windowsOf(point).length > 0) ?? sorted[sorted.length - 1]
  const resets = windowsOf(latest)
    .map(([, window]) => (typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN))
    .filter((ms) => !Number.isNaN(ms))
  return {
    start,
    end,
    nextReset: resets.length > 0 ? iso(Math.max(...resets)) : null,
    usedPercentAbsent: latest.usedPercentAbsent,
  }
}

// Calls, tokens and dollars by group, model, role and harness, and each group's quota windows and balance.
// With a window (the run's), a group the run read but never called is listed with no calls, and the balance counts only
// the readings inside the window: one logged later, such as by a hand-run status, is not the run's saldo al terminar.
function summarizeLanes(calls, readings, prices, notes, window = null) {
  const summary = { calls: 0, usd: 0, tokens: laneZeroTokens(), groups: {}, byModel: {}, byRole: {}, byHarness: {} }
  for (const call of calls) {
    const tokens = laneTokens(call.usage ?? {})
    const usd = laneDollars(call, tokens, prices, notes)
    summary.calls++
    summary.usd += usd
    addTokens(summary.tokens, tokens)
    const group = (summary.groups[call.group] ||= { calls: 0, usd: 0, tokens: laneZeroTokens(), quota: {} })
    group.calls++
    group.usd += usd
    addTokens(group.tokens, tokens)
    const model = (summary.byModel[call.model] ||= { calls: 0, ok: 0, failed: 0, quota: 0, violation: 0, blocked: 0, usd: 0 })
    model.calls++
    model.usd += usd
    if (LANE_STATUSES.includes(call.status)) model[call.status]++
    const role = (summary.byRole[call.role] ||= { calls: 0, usd: 0 })
    role.calls++
    role.usd += usd
    if (call.harness) {
      const harness = (summary.byHarness[call.harness] ||= { calls: 0, ok: 0, failed: 0, quota: 0, violation: 0, blocked: 0, usd: 0, tokens: laneZeroTokens() })
      harness.calls++
      harness.usd += usd
      addTokens(harness.tokens, tokens)
      if (LANE_STATUSES.includes(call.status)) harness[call.status]++
    }
  }
  const balanceReadings = window ? readings.filter((reading) => reading.time >= window.start && reading.time <= window.end) : readings
  if (window) {
    for (const reading of balanceReadings) {
      for (const name of Object.keys(reading.groups ?? {})) summary.groups[name] ||= { calls: 0, usd: 0, tokens: laneZeroTokens(), quota: {} }
    }
  }
  for (const [name, group] of Object.entries(summary.groups)) {
    group.quota = quotaConsumed(groupReadings(name, calls, readings))
    group.balance = balanceOf(groupReadings(name, calls, balanceReadings))
  }
  return summary
}

// The version that the newest reading of each harness names, by harness. A reading with no harness names none.
function versionsOf(readings) {
  const newest = new Map()
  const named = readings.filter((reading) => reading.version && reading.harness).sort((a, b) => b.time - a.time)
  for (const reading of named) {
    if (!newest.has(reading.harness)) newest.set(reading.harness, reading.version)
  }
  return Object.fromEntries(newest)
}

// Every launch's lane rounds, counted by the model that served them. A lane round's
// provider is "<harness> <model>"; a native round's is "native", which counts nowhere.
function launchesOf(results) {
  const attempts = {}
  for (const result of results) {
    for (const unit of result.units || []) {
      for (const round of unit.rounds || []) {
        const lane = typeof round.provider === 'string' ? /^\S+ (.+)$/.exec(round.provider) : null
        if (!lane) continue
        const tally = (attempts[lane[1]] ||= { attempts: 0, approved: 0 })
        tally.attempts++
        if (round.verdict === 'approve') tally.approved++
      }
    }
  }
  return { attempts }
}

// What the plans covered: the lanes' dollars beside the native dollars, and the lanes' share of both.
function totalsOf(nativeUsd, lanesUsd) {
  const totalUsd = nativeUsd + lanesUsd
  return { nativeUsd, lanesUsd, totalUsd, coveredShare: totalUsd === 0 ? 0 : lanesUsd / totalUsd }
}

// The lane log's share of the run, the run's calls being those inside its window, and of the usage session.
// The versions are each harness's, and version is agy's. The log is read from every install's directory (readAllLogs),
// so every launch of the run counts, whichever install wrote its calls.
function laneReport({ dataDir, runId, start, end, usage, results, prices, notes, cost }) {
  const entries = readAllLogs(dataDir)
  const isRunEntry = (entry) => entry.run === runId && (entry.kind === 'reading' || (entry.time >= start && entry.time <= end))
  const runLog = splitLog(entries.filter(isRunEntry))
  const sessionLog = usage ? splitLog(entries.filter((entry) => entry.session === usage.session)) : null
  const run = summarizeLanes(runLog.calls, runLog.readings, prices, notes, { start, end })
  const session = sessionLog ? summarizeLanes(sessionLog.calls, sessionLog.readings, prices, notes) : null
  const versions = versionsOf([...runLog.readings, ...(sessionLog ? sessionLog.readings : [])])
  return {
    version: versions.agy ?? null,
    versions,
    run: { ...run, ...launchesOf(results), choices: choicesOf(runLog.choices, runLog.tooks), work: workOf(runLog.tooks), quotaByHarness: quotaByHarness(run, runLog.calls) },
    session,
    totals: {
      run: totalsOf(cost ? cost.run.usd : 0, run.usd),
      session: cost && session ? totalsOf(cost.session.usd, session.usd) : null,
    },
  }
}

// The run's test baseline, or null when it is missing or unreadable.
function baselineOf(dir) {
  try {
    return readIfThere(path.join(dir, 'baseline.json'))
  } catch {
    return null
  }
}

// Runs the plan's test command in the integration worktree. It counts as known failures only when it failed
// and the run's baseline judges its output: every failure it names was failing before the run.
function runTests(graph, dir) {
  const r = spawnSync(graph.testCommand, {
    cwd: graph.integration.worktree,
    shell: true,
    encoding: 'utf8',
    timeout: TEST_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT')
  // A run that timed out or was killed did not finish, so its output cannot show that only known tests fail.
  const finished = !timedOut && r.status !== null
  const output = `${r.stdout || ''}\n${r.stderr || ''}`
  const knownFailuresOnly = finished && r.status !== 0 && judge(baselineOf(dir), { exitCode: r.status, output }).pass
  return { command: graph.testCommand, exitCode: r.status, passed: r.status === 0, timedOut, knownFailuresOnly }
}

// The RADAR figures for the owner's five goals, each read from the report's own figures. A figure whose
// source was not measured is null: without usage there are no native dollars or share, and without a saved
// result there are no quality counts.
function radarOf({ speed, cost, lanes, quality }) {
  const nativeUsd = cost ? cost.run.usd : null
  const byHarness = Object.fromEntries(Object.entries(lanes.run.byHarness).map(([name, harness]) => [name, harness.calls]))
  return {
    rapid: { runMs: speed.run.ms, attempts: quality.attempts, climbed: quality.climbed, escalated: quality.escalated },
    autonomous: { questions: quality.questions },
    delegation: {
      laneCalls: lanes.run.calls,
      nativeUsd,
      lanesUsd: lanes.totals.run.lanesUsd,
      laneShare: cost ? lanes.totals.run.coveredShare : null,
      byHarness,
      byGroup: Object.fromEntries(Object.entries(lanes.run.groups).map(([name, group]) => [name, { calls: group.calls, balance: group.balance }])),
      work: lanes.run.work,
      quotaByHarness: lanes.run.quotaByHarness,
    },
    affordable: { totalUsd: cost ? lanes.totals.run.totalUsd : null, nativeUsd, lanesUsd: lanes.totals.run.lanesUsd },
    robust: {
      merged: quality.merged,
      adopted: quality.adopted,
      blocked: quality.blocked,
      testsPassed: quality.tests ? quality.tests.passed : null,
      testsKnownFailuresOnly: quality.tests ? quality.tests.knownFailuresOnly : null,
      findings: quality.findings,
      finalVerdict: quality.finalReview ? quality.finalReview.verdict : null,
    },
  }
}

// What the session exported of the superdelegation switch: on, off, or null when it was not exported.
function superdelegationOf(env) {
  const on = env.AETHER_SUPERDELEGATION
  return { on: on === 'on' ? true : on === 'off' ? false : null }
}

// When a swarm run was compiled, in ms: the state's compiledAt, or the graph's modification time when the state has none.
// It starts the run's window in report(), and it places the run among an autonomous run's (lib/autonomy.js).
function runStartOf(dir) {
  let state = null
  try {
    state = readIfThere(path.join(dir, 'state.json'))
  } catch {
    state = null
  }
  return state && state.compiledAt ? Date.parse(state.compiledAt) : fs.statSync(path.join(dir, 'graph.json')).mtimeMs
}

// The records of the swarm runs finalized into the data directory's runs.jsonl across shared and legacy dirs. A
// line that is not JSON is skipped, and so is a file that cannot be read.
function finalizedRecords(dataDir = null) {
  const records = []
  for (const install of run.sharedReadDirs(process.env, dataDir || null)) {
    let text
    try {
      text = fs.readFileSync(path.join(install, 'runs.jsonl'), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line)
        if (record && record.status === 'finalized') records.push(record)
      } catch {
        // A line that is not JSON is skipped.
      }
    }
  }
  return records
}

// The run's window starts when the plan was compiled and ends when the result was saved, or now.
function report(cwd, runId, { session = null, tests = true, dataDir = run.dataDir(), prices = loadPrices(), now = Date.now(), env = process.env } = {}) {
  run.assertRunId(runId)
  const { mainRoot } = repoPaths(cwd)
  const dir = run.runDir(mainRoot, runId)
  const graphFile = path.join(dir, 'graph.json')
  if (!fs.existsSync(graphFile)) throw new Error(`run ${runId} not found in ${mainRoot}`)
  const graph = run.readJson(graphFile)
  const resultFile = path.join(dir, 'result.json')
  const results = readResults(dir)
  const saved = fs.existsSync(resultFile)
  const notes = []
  if (!saved) notes.push('no result.json in the run directory: save the workflow result there for quality counts and the end of the window')

  const start = runStartOf(dir)
  const end = saved ? fs.statSync(resultFile).mtimeMs : now
  const sessions = readUsage(dataDir, { since: start })
  let usage = null
  if (session) {
    usage = sessions.get(session) || null
    if (!usage) throw new Error(`usage session ${session} not found in ${path.join(dataDir, 'usage')}`)
  } else {
    usage = runSession(sessions, launchingSessionOf(dir), start, end)
  }
  if (!usage) notes.push('no usage recorded during the run: was the session started with claude --agent aether:lead?')
  const inRun = usage ? usage.entries.filter((entry) => within(entry, start, end)) : []
  const cost = usage
    ? {
        basis: `${prices.basis}, ${prices.snapshot}`,
        run: { ...summarize(usage, inRun, prices), agents: agentsOf(usage, inRun, prices) },
        session: summarize(usage, usage.entries, prices),
      }
    : null
  const lanes = laneReport({ dataDir, runId, start, end, usage, results, prices, notes, cost })

  const speed = {
    run: { start: iso(start), end: iso(end), ms: end - start },
    swarm: usage ? span(inRun.filter((entry) => isAether(usage, entry))) : null,
    session: usage ? span(usage.entries) : null,
  }
  // The durations around the models (spec 036 R18): the recorded classes with the quota wait
  // among them. A run with no timings.jsonl and no quota pause that names it reports as today,
  // with no error and no timings key.
  const rawTimings = timingsOf(dir)
  const quotaWait = quotaWaitOf(mainRoot, runId, now)
  let timings = null
  if (!rawTimings.none || quotaWait.count > 0) {
    const byClass = { ...rawTimings.byClass }
    if (quotaWait.count > 0) byClass['wait-quota'] = { ...quotaWait }
    timings = { byClass, totalMs: Object.values(byClass).reduce((sum, item) => sum + item.ms, 0) }
  }
  if (timings) notes.push(`not a model: ${timingWallMs(mainRoot, dir, runId, now)}ms of ${speed.run.ms}ms`)
  const adopted = readIfThere(path.join(dir, 'adopted.json')) || {}
  const quality = { ...qualityOf(results, adopted, readFates(dir)), tests: tests ? runTests(graph, dir) : null }
  quality.ladder = ladderOf(results)
  for (const unit of quality.adoptedUnits || []) {
    notes.push(`${unit.id} was integrated by hand at ${String(unit.commit).slice(0, 10)}: ${unit.reason}`)
  }
  for (const unit of quality.fixedUnits || []) {
    const widened = Array.isArray(unit.widened) && unit.widened.length > 0 ? ` (widened: ${unit.widened.join(', ')})` : ''
    notes.push(`${unit.id} was fixed in flight by the Lead at ${String(unit.commit).slice(0, 10)}: ${unit.reason}${widened}`)
  }
  // A retry that ran as one sub-attempt per owned file (issue 14). The quality counts are unchanged:
  // the pass is still one attempt of the unit.
  for (const result of results) {
    for (const unit of result.units || []) {
      for (const round of unit.rounds || []) {
        if (!round || round.split !== true) continue
        const note = `${unit.id} attempt ${round.attempt} was a split pass of ${round.subAttempts} sub-attempts`
        if (!notes.includes(note)) notes.push(note)
      }
    }
  }

  return {
    runId,
    plan: graph.plan,
    usage: {
      session: usage ? usage.session : null,
      claudeCode: usage ? usage.claudeCode : null,
      runRequests: inRun.length,
      sessionRequests: usage ? usage.entries.length : 0,
    },
    speed,
    cost,
    lanes,
    ...(timings ? { timings } : {}),
    quality,
    radar: radarOf({ speed, cost, lanes, quality }),
    superdelegation: superdelegationOf(env),
    notes,
  }
}

// Deletes the usage sessions not written to for `days` (the usage meter's files never shrink). Before it deletes the
// parts of a session id, it adds what they spent to the session's summary (lib/spend-archive.js): a session whose
// summary cannot be written stays, for the next prune to try again, and leaves a trace of the failure under the data
// directory (prune-failures.json). A name that is not a session id goes with no summary.
function pruneUsage(dataDir, { days = 30, now = Date.now(), prices } = {}) {
  const root = path.join(dataDir, 'usage')
  const pruned = []
  if (!fs.existsSync(root)) return { pruned }
  for (const session of fs.readdirSync(root).sort()) {
    const dir = path.join(root, session)
    const written = newestIn(dir)
    if (written === null || now - written < days * DAY_MS) continue
    if (isSessionId(session)) {
      try {
        archiveSpend(dataDir, session, 'usage', { prices })
      } catch (err) {
        noteFailure(dataDir, `usage/${session}`, err, now)
        continue
      }
      clearFailure(dataDir, `usage/${session}`)
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      // Another prune deleted it first.
      if (err.code !== 'ENOENT') throw err
    }
    pruned.push(session)
  }
  return { pruned }
}

// The design seats' rounds (lib/seats.js), from the lane log: per seat, how many rounds an external model
// answered, how many went to the native agent and why, and per model the calls and dollars; for the lanes,
// the same summary as a run's. A round is one `aether-lane seat`: an external call, or a native answer. The lane log of
// every install is read (readAllLogs), so a round that was made from the other install counts.
function seatsReport({ dataDir = run.dataDir(), session = null, since = 0, prices = loadPrices() } = {}) {
  const ofSession = (entry) => session === null || entry.session === session
  const entries = readAllLogs(dataDir, { since }).filter(ofSession)
  const calls = entries.filter((entry) => entry.kind === 'call' && typeof entry.seat === 'string')
  const answers = entries.filter((entry) => entry.kind === 'seat')
  const notes = []
  const bySeat = {}
  const seatOf = (name) => (bySeat[name] ||= { rounds: 0, external: 0, native: 0, off: 0, reasons: {}, models: {} })
  // A round whose entry names the reference pair of its decision lists it with the reason, in the order of the log.
  const decide = (seat, entry) => {
    if (entry.reference) (seat.decisions ||= []).push({ status: entry.status, reason: entry.reason ?? null, reference: entry.reference ?? null })
  }
  for (const call of calls) {
    const seat = seatOf(call.seat)
    seat.rounds++
    decide(seat, call)
    const model = (seat.models[`${call.harness} ${call.model}`] ||= { rounds: 0, ok: 0 })
    model.rounds++
    if (call.status === 'ok') {
      seat.external++
      model.ok++
    } else {
      seat.native++
      seat.reasons[`external ${call.status}`] = (seat.reasons[`external ${call.status}`] || 0) + 1
    }
  }
  for (const answer of answers) {
    const seat = seatOf(answer.seat)
    if (answer.status === 'off') {
      seat.off++
      continue
    }
    seat.rounds++
    seat.native++
    decide(seat, answer)
    const reason = answer.reason || 'unknown'
    seat.reasons[reason] = (seat.reasons[reason] || 0) + 1
  }
  const rounds = Object.values(bySeat).reduce((sum, seat) => sum + seat.rounds, 0)
  const external = Object.values(bySeat).reduce((sum, seat) => sum + seat.external, 0)
  const lanes = summarizeLanes(calls, [], prices, notes)
  return { session, since, rounds, external, externalShare: rounds === 0 ? null : external / rounds, bySeat, lanes, notes }
}

function aetherVersion() {
  return run.readJson(path.join(__dirname, '..', '.claude-plugin', 'plugin.json')).version
}

// A whole number from 1 given as a flag's value (a string) or a number.
function positiveInt(value, flag) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a whole number from 1`)
  return n
}

// Saves the fate of finding `finding` of final review `review` (the last one that ran, by default) in the run's
// findings.json, replacing an earlier fate of the same finding (R22). It returns the entry it saved. A deferred fate names
// its issue and a discarded one its reason; a finding must be in the review it names.
function recordFinding(cwd, runId, { finding, fate, issue = null, reason = null, review = null } = {}) {
  run.assertRunId(runId)
  const { mainRoot } = repoPaths(cwd)
  const dir = run.runDir(mainRoot, runId)
  if (!fs.existsSync(path.join(dir, 'graph.json'))) throw new Error(`run ${runId} not found in ${mainRoot}`)
  if (!FATES.includes(fate)) throw new Error(`--fate must be one of ${FATES.join(', ')}`)
  if (fate === 'deferred' && (issue === null || issue === '')) throw new Error('a deferred finding needs --issue <n>')
  if (fate === 'discarded' && (reason === null || reason.trim() === '')) throw new Error('a discarded finding needs --reason <text>')
  const reviews = doneReviewsOf(readResults(dir))
  if (reviews.length === 0) throw new Error(`run ${runId} has no final review that ran`)
  const k = review === null ? reviews.length : positiveInt(review, '--review')
  if (k > reviews.length) throw new Error(`final review ${k} is not in run ${runId}, which has ${reviews.length}`)
  const n = positiveInt(finding, '--finding')
  const count = (reviews[k - 1].findings || []).length
  if (n > count) throw new Error(`finding ${n} is not in final review ${k}, which has ${count}`)
  const entry = { review: k, finding: n, fate, reviews: reviews.length }
  if (issue !== null) entry.issue = positiveInt(issue, '--issue')
  if (reason !== null) entry.reason = reason
  const kept = readFates(dir).filter((item) => !(item.review === k && item.finding === n))
  run.writeJson(path.join(dir, 'findings.json'), [...kept, entry])
  const item = (reviews[k - 1].findings || [])[n - 1]
  const rawRule = typeof item === 'string' ? item : (item && (item.what || item.title || item.message || item.text)) || ''
  if (typeof rawRule === 'string' && rawRule.trim()) {
    const scope = item && typeof item.file === 'string' && item.file ? [item.file] : ['*']
    const rule = fate === 'discarded' && reason ? `${rawRule.trim()} (discarded: ${reason.trim()})` : rawRule.trim()
    // The issue of a deferred finding reaches its pending line (spec 066 R7); with no --issue, the capture has none.
    capturePending(mainRoot, { scope, rule, cause: 'review-ruling', evidence: [`run:${runId}`, `review:${k}`, `finding:${n}`, `fate:${fate}`], issue: entry.issue })
  }
  return entry
}

// Records the run in runs.jsonl, then removes its worktrees, the branches whose work is integrated and, when nothing is
// waiting (no retained branch, no patch of a task not integrated), its run directory. With `requireSettledReview`, as
// aether-report finalize calls it, the run's last final review must be settled first (R22); `autonomy` is the module
// lib/autonomy.js, handed in so this file does not require it, for the honest stop of an autonomous run.
function finalize(cwd, runId, options = {}) {
  const { now = Date.now(), dataDir = run.dataDir() } = options
  const mainRoot = repoPaths(cwd).mainRoot
  let state = null
  try {
    state = readIfThere(path.join(run.runDir(mainRoot, runId), 'state.json'))
  } catch {
    state = null
  }
  const r = report(cwd, runId, { ...options, dataDir })
  const dir = run.runDir(mainRoot, runId)
  const launching = launchingSessionOf(dir)
  const session = recordSessionOf(launching, r.usage.session)
  // A run whose last final review has an open finding is refused (R22), unless the session's autonomous run has stopped
  // at a ceiling: then the run is recorded with its final review pending, and the reason. A quota pause is no stop (R30):
  // the run resumes by itself, so finalize refuses until it has resumed.
  const gap = options.requireSettledReview ? finalReviewGap(doneReviewsOf(readResults(dir)), readFates(dir)) : null
  let pending = null
  if (gap) {
    const sessionOfRun = (state && state.session) || null
    const stop = autonomousStop(options.autonomy, mainRoot, sessionOfRun, dataDir, runStartOf(dir))
    if (stop === null && quotaPausedRun(options.autonomy, mainRoot, sessionOfRun, dataDir)) {
      throw new Error(`finalize refused: the autonomous run is paused by quota; finalize after it resumes. Until then: ${gap}`)
    }
    if (stop === null) throw new Error(`finalize refused: ${gap}`)
    pending = `the autonomous run ${STOP_PHRASE[stop]} before the final review was settled: ${gap}`
  }
  const versions = { aether: aetherVersion(), claudeCode: r.usage.claudeCode }
  // One version per lane harness that the lane log saw: agy's among them, as versions.agy.
  Object.assign(versions, r.lanes.versions)
  const record = {
    runId,
    status: 'finalized',
    finalizedAt: iso(now),
    repo: mainRoot,
    plan: r.plan,
    session,
    // R33 wants one id for the record and the report, so `session` is the report's. The launching session is kept
    // apart here, so the autonomous run that launched the swarm still counts it (spec 041 C4).
    ...(launching && launching !== session ? { launchSession: launching } : {}),
    versions,
    report: r,
    ...(pending ? { finalReviewPending: true, finalReviewReason: pending } : {}),
  }
  run.appendRecord(record, options.dataDir ?? run.sharedDir())
  return { record, cleanup: sweepRun(cwd, runId, { finish: true }) }
}

const cleanLinePart = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim()

// The command that removes an installed skill from the project and its link (spec 060 R10, finding 15): the same text
// as the uninstall command of skill-auto.js, built from the name so that a run recorded with the short form still reads right.

function formatInstalledItem(item, project) {
  const name = cleanLinePart(typeof item === 'string' ? item : item && item.name)
  if (!name) return null
  return `${name} (${project}: ${require('./skill-auto.js').uninstallCommand(name)})`
}

function formatRejectedItem(item) {
  const name = cleanLinePart(typeof item === 'string' ? item : item && item.name)
  if (!name) return null
  const reasons = item && typeof item === 'object' && Array.isArray(item.reasons)
    ? item.reasons.map(cleanLinePart).filter(Boolean)
    : (item && typeof item === 'object' && item.reason ? [cleanLinePart(item.reason)].filter(Boolean) : [])
  return reasons.length > 0 ? `${name} (${reasons.join(', ')})` : name
}

function formatErrorItem(item) {
  if (typeof item === 'string') return cleanLinePart(item) || null
  if (!item || typeof item !== 'object') return null
  const detail = cleanLinePart(item.message || item.error || item.reason || '')
  const topic = cleanLinePart(item.topic || '')
  if (topic && detail) return `${topic}: ${detail}`
  return detail || topic || null
}

// Formats auto-skill search runs in one line for the closing brief (spec 060 R10). Only the runs of `repo` (by default
// the main checkout of `cwd`, the root the runs are recorded under) and, when `session` is given, of that session: a run
// with no session is left out then. Returns '' when there is no activity.
function skillsLine({ dataDir, repo = null, session = null, cwd = null } = {}) {
  let scope = repo
  if (!scope && cwd) {
    try {
      scope = repoPaths(cwd).mainRoot
    } catch {
      scope = path.resolve(cwd)
    }
  }
  const entries = readAutoRuns(dataDir, { repo: scope }).filter((entry) => !session || entry.session === session)
  if (entries.length === 0) return ''
  // Each run of a session repeats what a retry repeats, so each skill, rejection and failure is listed once (finding 10).
  // Installed is keyed by its text (name and project, the uninstall command follows the name); rejected by name; failures by
  // text, kept in the order of their latest occurrence, so the last one is the most recent.
  const installed = new Map()
  const rejected = new Map()
  const failures = []
  // The drain's messages are pending, not failures (seventh review, finding 9): they are listed under their own label.
  const pending = []
  for (const entry of entries) {
    const runProject = entry.project || (entry.repo ? path.basename(entry.repo) : '') || 'proyecto'
    for (const item of Array.isArray(entry.installed) ? entry.installed : []) {
      const project = cleanLinePart((item && typeof item === 'object' && item.project) || runProject)
      const text = formatInstalledItem(item, project)
      if (text && !installed.has(text)) installed.set(text, text)
    }
    for (const item of Array.isArray(entry.rejected) ? entry.rejected : []) {
      const text = formatRejectedItem(item)
      const name = cleanLinePart(typeof item === 'string' ? item : item && item.name)
      if (text && !rejected.has(name)) rejected.set(name, text)
    }
    for (const item of Array.isArray(entry.errors) ? entry.errors : []) {
      const text = formatErrorItem(item)
      if (!text) continue
      const at = failures.indexOf(text)
      if (at >= 0) failures.splice(at, 1)
      failures.push(text)
    }
    for (const item of Array.isArray(entry.drainErrors) ? entry.drainErrors : []) {
      const text = formatErrorItem(item)
      if (!text) continue
      const at = pending.indexOf(text)
      if (at >= 0) pending.splice(at, 1)
      pending.push(text)
    }
  }
  const parts = []
  if (installed.size > 0) parts.push(`Instaladas: ${[...installed.values()].join(', ')}`)
  if (rejected.size > 0) parts.push(`Rechazadas: ${[...rejected.values()].join(', ')}`)
  if (failures.length > 0) {
    const more = failures.length > 1 ? ` (+${failures.length - 1} more)` : ''
    parts.push(`Fallos: ${failures[failures.length - 1]}${more}`)
  }
  if (pending.length > 0) {
    const more = pending.length > 1 ? ` (+${pending.length - 1} more)` : ''
    parts.push(`Pendientes: ${pending[pending.length - 1]}${more}`)
  }
  return parts.join(' | ')
}

// skillsReport (aether-report --skills) reads only the already-resolved data directory's skills/*.jsonl (R17, A8).
// It does not aggregate other install directories.
module.exports = { readUsage, pickSession, report, finalize, recordFinding, pruneUsage, seatsReport, runStartOf, finalizedRecords, skillsReport, skillsLine }
