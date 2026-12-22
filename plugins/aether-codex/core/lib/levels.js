'use strict'

// Independent requirements for superdelegated work (069). The step remains the durable key for
// old records and owner placements. Only new routed tasks get a policy and a catalog fingerprint.
// Family: none.

const { createHash } = require('node:crypto')
const { NATIVE_HARNESS, EFFORTS } = require('./pairs.js')
const { tenths, minimumFor } = require('./superdelegation.js')
const native = row => row.harness === NATIVE_HARNESS

function validateLevels(ladder) {
  const policy = ladder.law.routing
  if (policy === undefined) return
  if (!policy || typeof policy.version !== 'string' || !policy.version.trim() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(policy.measuredOn) || !Array.isArray(policy.targets) || policy.targets.length !== ladder.rungs.length ||
      !policy.targets.every((n, i, a) => Number.isFinite(n) && n > 0 && n <= 100 && tenths(n) / 10 === n &&
        (!i || tenths(n) - tenths(a[i - 1]) >= Math.max(1, tenths(ladder.law.minJumpPoints))))) {
    throw new Error('ladder: law.routing needs a version and an increasing target for each step')
  }
}

// Order is significant for ties. A changed table may not reinterpret an open task's author.
function catalogOf(ladder, rows) {
  const data = rows.map(p => [p.id, p.family, p.group, p.slug, p.intelligence, p.costPerTaskUsd, p.checked, p.estimateOf, !!p.ownerDecision])
  return createHash('sha256').update(JSON.stringify([ladder, data])).digest('hex')
}

// Validate again at the detached runner. The table can change between planning and execution.
function checkCatalog(ladder, rows, pin) {
  const catalog = catalogOf(ladder, rows)
  if (pin && (pin.catalog !== catalog || pin.version !== ladder.law.routing?.version)) {
    throw new Error('the saved policy or catalog changed. Resume with the original version or open a new task')
  }
  return catalog
}

function nativeAt(rows, ladder, floor, authors = [], review = null) {
  return rows.filter(p => native(p) && p.checked === ladder.law.routing.measuredOn && !authors.includes(p.family) && Number.isFinite(p.costPerTaskUsd) &&
    (review ? EFFORTS.indexOf(p.effort) >= EFFORTS.indexOf(review) : ladder.law.candidateEfforts.includes(p.effort)) &&
    tenths(p.intelligence) >= tenths(floor))
    .sort((a, b) => a.costPerTaskUsd - b.costPerTaskUsd || b.intelligence - a.intelligence)[0] || null
}

function levelFor(ladder, rows, step, improvement = null, pin = null) {
  const policy = ladder.law.routing
  if (!policy && !pin) return null
  const catalog = checkCatalog(ladder, rows, pin)
  const index = ladder.rungs.findIndex(r => r.step === step)
  if (index < 0) throw new Error('unknown routing step')
  const target = policy.targets[index]
  const fallback = nativeAt(rows, ladder, Math.max(target, improvement ?? 0))
  if (!fallback) {
    const error = new Error(`no permitted native fallback reaches ${Math.max(target, improvement ?? 0)} points at level ${index + 1}`)
    error.code = 'NO_NATIVE_FALLBACK'
    throw error
  }
  return { version: policy.version, measuredOn: policy.measuredOn, catalog, level: index + 1, target,
    improvement, minimum: minimumFor(target, improvement, 'implementer'), fallback: fallback.id, fallbackPoints: fallback.intelligence }
}

function authorOf(rows, id) {
  const pair = rows.find(row => row.id === id)
  if (!pair || !Number.isFinite(pair.intelligence)) throw new Error(`no measured author for ${id}`)
  return pair
}

function writerOf(rows, id, route) {
  const author = authorOf(rows, id)
  if (tenths(author.intelligence) < tenths(route.minimum) || (!author.estimateOf && author.checked !== route.measuredOn)) {
    throw new Error('the writer is below the required level or stale')
  }
  return author
}

function afterRejection(ladder, author) {
  return (tenths(author.intelligence) + tenths(ladder.law.minJumpPoints)) / 10
}

// A supervisor has no point tolerance. An explicit higher Review keeps the corresponding native
// reference as a lower bound. Allow the native switch only to a family independent of the writer.
function reviewFor(ladder, rows, route, author, review) {
  const pos = Math.min(ladder.rungs.length, Math.max(ladder.supervisorFloor, route.level + 1))
  let target = ladder.law.routing.targets[pos - 1]
  const rung = ladder.rungs[pos - 1]
  if (EFFORTS.indexOf(review) > EFFORTS.indexOf(rung.effort)) {
    target = Math.max(target, authorOf(rows, `claude/${rung.model}@${review}`).intelligence)
  }
  const effort = EFFORTS[Math.max(EFFORTS.indexOf(review), EFFORTS.indexOf(rung.effort))]
  const improvement = author.intelligence
  const fallback = nativeAt(rows, ladder, Math.max(target, improvement), [author.family], effort)
  return { ...route, level: pos, target, improvement, minimum: minimumFor(target, improvement, 'supervisor'), fallback: fallback?.id ?? null, fallbackPoints: fallback?.intelligence ?? null }
}

function basisOf(author) {
  return author.estimateOf ? 'estimate' : author.costPerTaskUsd == null ? 'proxy' : 'measured'
}

module.exports = { basisOf, validateLevels, checkCatalog, levelFor, authorOf, writerOf, afterRejection, reviewFor }
