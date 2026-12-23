'use strict'

// State, views and verdicts for unit worktree delegate ladders.
// Family: wt.

const fs = require('node:fs')
const path = require('node:path')
const { repoPaths } = require('./git.js')
const run = require('./run.js')
const { digest: computeDigest } = require('./lanes.js')
const { loadLadder, newState, supervisorOf, judge } = require('./ladder.js')
const { loadGraph } = require('./worktrees.js')
const { loadPairs } = require('./pairs.js')
const levels = require('./levels.js')
const { capturePending } = require('./lessons.js')

function ladderFile(runDir, taskId) {
  return path.join(runDir, 'ladder', `${taskId}.json`)
}

function expectedVerdictFile(runDir, taskId) {
  return path.join(runDir, 'ladder', `${taskId}-verdict.json`)
}

function initialRecord(ladder, routed) {
  const firstRung = ladder.rungs[0]
  const state = newState(ladder)
  const next = {
    step: firstRung.step,
    kind: 'first',
    cause: null,
    effort: firstRung.effort,
    carry: false,
  }
  return { state, next, ...(routed && ladder.law.routing ? { routed: true, startedAt: Date.now() } : {}) }
}

function buildView(state, next, ladder, taskId, route, rows) {
  const isOpen = state.status === 'open'
  let step = null
  let model = null
  let effort = null
  let supervisor = null
  let position = null
  const of = ladder.rungs.length

  if (isOpen) {
    const idx = ladder.rungs.findIndex((r) => r.step === state.step)
    if (idx < 0) throw new Error(`ladder: unknown step ${state.step}`)
    const rung = ladder.rungs[idx]
    step = rung.step
    model = rung.model
    effort = rung.effort
    if (route) {
      const fallback = levels.authorOf(rows, route.fallback)
      model = fallback.model
      effort = fallback.effort
    }
    const sup = supervisorOf(ladder, rung.step)
    supervisor = { model: sup.model, effort: sup.effort }
    position = idx + 1
  }

  return {
    task: taskId,
    ...(route ? { route } : {}),
    status: state.status,
    step,
    model,
    effort,
    supervisor,
    position,
    of,
    kind: next.kind,
    cause: next.cause,
    ...(next.reason ? { reason: next.reason } : {}),
    attempts: state.attempts,
    ...(state.blockedCount ? { blockedCount: state.blockedCount } : {}),
  }
}

function ladderCommand(cwd, runId, taskId, opts = {}) {
  const { mainRoot, gitCommonDir } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  if (!graph.tasks || !graph.tasks[taskId]) {
    throw new Error(`task ${taskId} is not in run ${runId}`)
  }

  const ladder = opts.ladder || loadLadder()
  const runDir = run.runDir(mainRoot, runId)
  const stateFile = ladderFile(runDir, taskId)

  if (opts.verdict !== undefined) {
    if (!['approve', 'fix', 'infeasible', 'attempt'].includes(opts.verdict)) {
      throw new Error(`unknown verdict: ${opts.verdict}`)
    }
    if (opts.payload === undefined) {
      throw new Error('--verdict requires --payload')
    }
  }

  if (opts.payload !== undefined) {
    if (opts.digest === undefined) {
      throw new Error('--payload requires --digest')
    }
    const expected = expectedVerdictFile(runDir, taskId)
    if (path.resolve(opts.payload) !== path.resolve(expected)) {
      throw new Error(`payload path must be ${expected}`)
    }
  }

  if (opts.digest !== undefined && opts.payload === undefined) {
    throw new Error('--digest requires --payload')
  }

  if (opts.verdict === undefined && opts.payload !== undefined) {
    throw new Error('--payload requires --verdict')
  }

  let record
  if (fs.existsSync(stateFile)) {
    record = run.readJson(stateFile)
  } else {
    record = initialRecord(ladder, graph.lanes?.superdelegation)
  }

  // Records without a policy predate independent levels. Never opt them in on a resume.
  const rows = record.routed ? loadPairs().pairs : null
  const getRoute = (state, gain) => {
    if (!rows || state.status !== 'open') return undefined
    const route = levels.levelFor(ladder, rows, state.step, gain, record.route)
    if (!route) throw new Error('missing routing policy for an open unit')
    return { ...route, review: graph.tasks[taskId].review || 'high' }
  }
  const route = getRoute(record.state, record.route?.improvement)
  if (route) record.route = route

  if (opts.verdict === undefined) {
    if (!fs.existsSync(stateFile)) {
      run.writeJson(stateFile, record)
    }
    return buildView(record.state, record.next, ladder, taskId, route, rows)
  }

  if (!fs.existsSync(opts.payload)) {
    throw new Error(`payload file not found: ${opts.payload}`)
  }

  const text = fs.readFileSync(opts.payload, 'utf8')
  if (computeDigest(text) !== opts.digest) {
    throw new Error('digest does not match the payload file')
  }

  let body
  try {
    body = JSON.parse(text)
  } catch (err) {
    throw new Error(`payload is not valid JSON: ${err.message}`)
  }
  const verdict = {
    kind: opts.verdict,
    findings: body.findings,
    reason: body.reason,
    status: body.status,
  }

  const result = judge(record.state, verdict, ladder)
  if (!result.accepted) {
    return { accepted: false, rejection: result.error }
  }

  const updatedRecord = { state: result.state, next: result.next || record.next }
  if (route) {
    const rise = result.next?.kind === 'rise'
    if (!body.authorPair) throw new Error('a routed verdict requires the pair that wrote the result')
    const author = levels.writerOf(rows, body.authorPair, route)
    const supervisor = body.supervisorPair ? levels.authorOf(rows, body.supervisorPair) : null
    if (supervisor) {
      const review = levels.reviewFor(ladder, rows, route, author, route.review)
      if (supervisor.family === author.family || supervisor.intelligence < review.minimum ||
          (!supervisor.estimateOf && supervisor.checked !== route.measuredOn)) {
        throw new Error('the supervisor must be independent and meet the review minimum')
      }
    }
    const gain = rise ? levels.afterRejection(ladder, author) : route.improvement
    updatedRecord.routed = true
    updatedRecord.startedAt = record.startedAt ?? Date.now()
    updatedRecord.history = record.history || []
    if (opts.verdict !== 'attempt' || result.state.status === 'blocked') {
      const time = Date.now()
      updatedRecord.history.push({
        level: route.level, target: route.target, improvement: route.improvement, role: 'implementer',
        author: author.id, points: author.intelligence, basis: levels.basisOf(author), verdict: opts.verdict, cause: result.next?.cause,
        minimum: route.minimum, time, elapsedMs: Math.max(0, time - (updatedRecord.history.at(-1)?.time ?? updatedRecord.startedAt)),
        firstTry: opts.verdict === 'approve' && body.firstTry === true && updatedRecord.history.length === 0,
        supervisor: supervisor ? { id: supervisor.id, points: supervisor.intelligence } : null,
        timeToApprovalMs: opts.verdict === 'approve' ? Math.max(0, time - updatedRecord.startedAt) : null,
        findings: Array.isArray(body.findings) ? body.findings.length : 0,
      })
    }
    try {
      updatedRecord.route = getRoute(result.state, gain) ?? route
    } catch (err) {
      // Preserve a real rejection even when no permitted backup can exceed the author.
      if (!rise || err.code !== 'NO_NATIVE_FALLBACK') throw err
      updatedRecord.state = { ...result.state, status: 'blocked' }
      updatedRecord.next = { kind: 'blocked', cause: 'no-fallback', reason: err.message }
      updatedRecord.route = route
    }
  }
  run.writeJson(stateFile, updatedRecord)
  if (opts.verdict === 'fix' && Array.isArray(body.findings) && body.findings.length > 0) {
    for (const f of body.findings) {
      const m = typeof f === 'string' && /^([^:\s]+)(?::(\d+)(?::\d+)?)?:\s*(.+)$/.exec(f.trim())
      const file = typeof f === 'string' ? m?.[1] : f?.file
      const line = typeof f === 'string' ? Number(m?.[2]) : f?.line
      const rule = typeof f === 'string' ? m?.[3] ?? f.trim() : f?.what
      if (typeof rule !== 'string' || !rule.trim()) continue
      const hasFile = typeof file === 'string' && file.length > 0
      const evidence = ['run:' + runId, 'task:' + taskId]
      if (hasFile && Number.isSafeInteger(line) && line > 0) evidence.push('source:' + file + ':' + line)
      capturePending(mainRoot, { scope: hasFile ? [file] : ['*'], rule, cause: 'swarm-fix', evidence }, { gitCommonDir })
    }
  }

  return {
    accepted: true,
    ...buildView(updatedRecord.state, updatedRecord.next, ladder, taskId, updatedRecord.state.status === 'open' ? updatedRecord.route : null, rows),
  }
}

// A relaunch that names a unit whose ladder is spent starts it a new one: the spent state is kept next to it as
// <task>.spent-<n>.json, so nothing is lost and the report still counts it. A ladder is spent when it is exhausted
// or when the unit was blocked twice for the same cause (the Lead fixes the plan, then relaunches). An open ladder
// is never touched (R3).
function resetSpent(runDir, taskIds) {
  const reset = []
  for (const taskId of taskIds) {
    const file = ladderFile(runDir, taskId)
    if (!fs.existsSync(file)) continue
    const record = run.readJson(file)
    if (!record || !record.state || !['exhausted', 'blocked'].includes(record.state.status)) continue
    let n = 1
    while (fs.existsSync(path.join(runDir, 'ladder', `${taskId}.spent-${n}.json`))) n++
    fs.renameSync(file, path.join(runDir, 'ladder', `${taskId}.spent-${n}.json`))
    reset.push(taskId)
  }
  return reset
}

module.exports = { ladderCommand, resetSpent }
