'use strict'

// The owner's list of irreversible Bash commands that no grant covered: one JSON line per command, in
// <mainRoot>/.aether/pending.jsonl, so every such step reaches the owner in one place.
// Family: none.

const fs = require('node:fs')
const path = require('node:path')
const { withLock } = require('./common.js')

function pendingFile(mainRoot) {
  return path.join(mainRoot, '.aether', 'pending.jsonl')
}

// Appends one entry as a JSON line. Returns false when it cannot be written; never throws.
function appendPending(mainRoot, entry) {
  try {
    const file = pendingFile(mainRoot)
    return withLock(file, () => {
      fs.appendFileSync(file, JSON.stringify(entry) + '\n')
      return true
    })
  } catch {
    return false
  }
}

// The entries in the order they were appended. A line that is not a JSON object is skipped, so one
// bad line does not hide the rest; [] when there is no file.
function readPending(mainRoot) {
  const file = pendingFile(mainRoot)
  if (!fs.existsSync(file)) return []
  const entries = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    try {
      const entry = JSON.parse(line)
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) entries.push(entry)
    } catch {
      // Skipped: a malformed line is not an entry.
    }
  }
  return entries
}

// Removes entries for which predicate(entry) is truthy by rewriting the file atomically via a
// temporary file and renameSync. Returns the number of removed entries; preserves the rest intact.
function removePending(mainRoot, predicate) {
  if (typeof predicate !== 'function') return 0
  const file = pendingFile(mainRoot)
  try {
    return withLock(file, () => removePendingLocked(file, predicate))
  } catch {
    return 0
  }
}

function removePendingLocked(file, predicate) {
  if (!fs.existsSync(file)) return 0
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const kept = []
  let removed = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let parsed = null
    let isObj = false
    try {
      parsed = JSON.parse(line)
      isObj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    } catch {
      // Keep non-JSON/malformed lines intact so nothing unrelated is dropped.
    }
    if (isObj && predicate(parsed)) {
      removed += 1
    } else {
      kept.push(line)
    }
  }
  if (removed === 0) return 0
  const tmpFile = path.join(
    path.dirname(file),
    `pending.jsonl.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`
  )
  try {
    fs.writeFileSync(tmpFile, kept.length > 0 ? kept.join('\n') + '\n' : '')
    fs.renameSync(tmpFile, file)
    return removed
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
    } catch {}
    return 0
  }
}

module.exports = { pendingFile, appendPending, readPending, removePending }
