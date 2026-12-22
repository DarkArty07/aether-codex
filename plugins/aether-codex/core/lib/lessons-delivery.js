'use strict'

// Delivery of the learning rules and the recurrence of their causes (spec 066 R13 to R16, R19): records which rule reached
// which job and task, and flags a mention whose rule had already been delivered to the same job before it was observed.
// Deterministic and offline: no model call, no network, no reading of conversations.
// Family: lessons.

const fs = require('node:fs')
const path = require('node:path')
const { isObject, readTextOrEmpty } = require('./common.js')
const { causeKey, jobOf } = require('./lessons-cases.js')

const DELIVERY_FILE = path.join('.aether', 'lessons-delivery.jsonl')

const deliveryPath = (mainRoot) => path.join(mainRoot, DELIVERY_FILE)

// spec 066 R19: one JSON line per element, one appendFileSync each, with at added when missing.
function recordDelivery(mainRoot, lines) {
  const file = deliveryPath(mainRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const record of lines) {
    const line = { ...record, at: typeof record.at === 'string' ? record.at : new Date().toISOString() }
    fs.appendFileSync(file, JSON.stringify(line) + '\n')
  }
}

// spec 066 R19: a reader skips a malformed line and never throws on it.
function readDeliveries(mainRoot) {
  const records = []
  for (const line of readTextOrEmpty(deliveryPath(mainRoot)).split('\n')) {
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

// spec 066 R13: the task of a mention is the item `task:<id>` of its evidence, or null.
function taskOf(evidence) {
  if (!Array.isArray(evidence)) return null
  const item = evidence.find((entry) => typeof entry === 'string' && /^task:.+/.test(entry))
  return item ? item.slice('task:'.length) : null
}

// spec 066 R13, R16: a mention is tied to a rule when both share the cause, or when a rule event of the case file names the
// rule and carries the mention's cause.
function isTied(mention, rule, links, roots) {
  const key = causeKey(mention, { roots })
  if (key === causeKey(rule, { roots })) return true
  return links.some((link) => isObject(link) && link.lesson === rule.id && Array.isArray(link.keys) && link.keys.includes(key))
}

// spec 066 R15: the first line of each (job, task) of the rule counts, so retries never change the signal. Among those, a
// line dated before the mention decides: a delivered one flags, otherwise an omitted one is kept, otherwise there is no evidence.
function stateOf(mention, rule, deliveries) {
  const job = jobOf(mention.evidence)
  const task = taskOf(mention.evidence)
  if (job === null) return { state: 'noEvidence', job: null, task }
  const observedAt = Date.parse(mention.at)
  const firstByTask = new Map()
  for (const entry of deliveries) {
    if (!isObject(entry) || entry.lesson !== rule.id || entry.job !== job) continue
    if (task !== null && entry.task !== task) continue
    const at = Date.parse(entry.at)
    if (Number.isNaN(at)) continue
    const key = entry.task ?? null
    const first = firstByTask.get(key)
    if (!first || at < first.at) firstByTask.set(key, { at, state: entry.state, task: key })
  }
  const earlier = [...firstByTask.values()].filter((entry) => entry.at < observedAt).sort((a, b) => a.at - b.at)
  const delivered = earlier.find((entry) => entry.state === 'delivered')
  if (delivered) return { state: 'delivered', job, task: delivered.task }
  const omitted = earlier.find((entry) => entry.state === 'omitted')
  if (omitted) return { state: 'omitted', job, task: omitted.task }
  return { state: 'noEvidence', job, task }
}

// spec 066 R13 to R16: classifies each (mention, rule) pair as delivered, omitted or without evidence. Pure: no file is read or written.
function recurrences(deliveries, mentions, rules, { links = [], roots = [] } = {}) {
  const flagged = []
  const omitted = []
  const noEvidence = []
  for (const mention of mentions) {
    for (const rule of rules) {
      if (!isTied(mention, rule, links, roots)) continue
      const { state, job, task } = stateOf(mention, rule, deliveries)
      const row = { lesson: rule.id, mention: mention.id, job, task }
      if (state === 'delivered') flagged.push(row)
      else if (state === 'omitted') omitted.push(row)
      else noEvidence.push(row)
    }
  }
  return { flagged, omitted, noEvidence }
}

module.exports = {
  deliveryPath,
  recordDelivery,
  readDeliveries,
  recurrences,
}
