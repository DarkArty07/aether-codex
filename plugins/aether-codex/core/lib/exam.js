'use strict'

// The Examiner's exams: acceptance tests kept outside the repository and run against a commit. `aether-exam` and seats.js call it.
// Family: none.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { git, repoPaths } = require('./git.js')
const { runShell } = require('./common.js')
const run = require('./run.js')
const { EXAMINER_SCHEMA, validate } = require('./lane-schemas.js')

const EXAM_DIR = '.aether/exam'
const EXAM_FILE = 'exam.json'
const FEATURE = /^specs\/\d{3}-[A-Za-z0-9][A-Za-z0-9._-]*$/
const TEST_TIMEOUT_SECONDS = 600
const OUTPUT_CHARS = 2000
// The copy of the exam a store replaces, and the folder a store fills before it takes the feature's place.
const PREV_SUFFIX = '.prev'
const NEXT_SUFFIX = '.next'

function assertFeature(feature) {
  if (typeof feature !== 'string' || !FEATURE.test(feature)) throw new Error(`the feature must be specs/NNN-<topic>, not ${feature}`)
}

// A repository's folder name in the store: its directory's name and a digest of its real path.
function repoKey(mainRoot) {
  const real = run.safeRealpath(mainRoot)
  const digest = crypto.createHash('sha256').update(real).digest('hex').slice(0, 12)
  return `${run.toId(path.basename(real))}-${digest}`
}

function examDir(dataDir, mainRoot, feature) {
  assertFeature(feature)
  return path.join(dataDir, 'exams', repoKey(mainRoot), path.basename(feature))
}

// Finds the first stored exam directory across sharedDir and legacy plugin installDirs.
function resolveExamDir(mainRoot, feature, dataDir = null) {
  assertFeature(feature)
  for (const base of run.sharedReadDirs(process.env, dataDir || null)) {
    const candidate = examDir(base, mainRoot, feature)
    if (fs.existsSync(path.join(candidate, EXAM_FILE))) return candidate
  }
  return null
}

// The first problem of an exam's answer and files, or null.
function examProblem(exam, dir) {
  const problem = validate(EXAMINER_SCHEMA, exam)
  if (problem !== null) return `exam.json: ${problem}`
  if (exam.tests.length === 0) return 'exam.json has no tests'
  const ids = new Set()
  for (const t of exam.tests) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t.id)) return `test id ${JSON.stringify(t.id)} must be a short name of letters, digits, dots, dashes or underscores`
    if (ids.has(t.id)) return `test id ${t.id} is used twice`
    ids.add(t.id)
    if (t.command.trim() === '') return `test ${t.id} has no command`
    for (const file of t.files) {
      if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return `test ${t.id} names ${file}, which is not under ${EXAM_DIR}/`
      if (!fs.existsSync(path.join(dir, file))) return `test ${t.id} names ${file}, which is not in the exam`
    }
  }
  return null
}

function readExam(dir) {
  const file = path.join(dir, EXAM_FILE)
  if (!fs.existsSync(file)) throw new Error(`${dir} has no ${EXAM_FILE}`)
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${file} is not JSON: ${err.message}`)
  }
}

// The tests of stored with those of incoming added by id: a test with the same id takes incoming's version in its
// place, the others are kept, and the notes are incoming's. The files are copied by the caller.
function mergeExams(stored, incoming) {
  const updated = new Map(incoming.tests.map((t) => [t.id, t]))
  const tests = stored.tests.map((t) => updated.get(t.id) ?? t)
  const known = new Set(stored.tests.map((t) => t.id))
  for (const t of incoming.tests) if (!known.has(t.id)) tests.push(t)
  return { ...incoming, tests }
}

function normalizeExamFile(file) {
  return file.replace(/\\/g, '/').replace(/^\.\//, '')
}

// Returns sorted incoming file paths that collide (differ in content) with a file listed by a kept test.
function mergeCollisions(stored, incoming, storedDir, incomingDir) {
  const updatedIds = new Set(incoming.tests.map((t) => t.id))
  const keptFiles = new Set()
  for (const t of stored.tests) {
    if (updatedIds.has(t.id)) continue
    for (const f of t.files) keptFiles.add(normalizeExamFile(f))
  }
  if (keptFiles.size === 0) return []
  const incomingFiles = new Set(collectFiles(incomingDir))
  const collisions = []
  for (const file of keptFiles) {
    if (!incomingFiles.has(file)) continue
    const existingPath = path.join(storedDir, file)
    const nextPath = path.join(incomingDir, file)
    if (!fs.existsSync(existingPath) || Buffer.compare(fs.readFileSync(existingPath), fs.readFileSync(nextPath)) !== 0) {
      collisions.push(file)
    }
  }
  return collisions.sort((a, b) => a.localeCompare(b))
}

// Keeps the exam in from (its exam.json and files) for feature. With merge, its tests are added to the stored
// ones by id (mergeExams); otherwise they replace the stored exam. Either way the exam replaced is kept, as the one
// copy in <feature>.prev/, before the new one takes its place. With move, from is removed afterwards, so the exam
// leaves the checkout it was written in.
function store(mainRoot, feature, from, { dataDir = run.sharedDir(), move = false, merge = false, replace = false } = {}) {
  if (merge && replace) throw new Error('merge and replace cannot be used together')
  const incoming = readExam(from)
  const problem = examProblem(incoming, from)
  if (problem !== null) throw new Error(problem)
  const dir = examDir(dataDir, mainRoot, feature)
  const previous = `${dir}${PREV_SUFFIX}`
  const next = `${dir}${NEXT_SUFFIX}`
  const stored = fs.existsSync(dir)
  let exam = incoming
  if (merge && stored) {
    const existing = readExam(dir)
    const collisions = mergeCollisions(existing, incoming, dir, from)
    if (collisions.length > 0) {
      throw new Error(`cannot merge exam: incoming files collide with kept tests: ${collisions.join(', ')}`)
    }
    exam = mergeExams(existing, incoming)
  }
  fs.rmSync(next, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  if (merge && stored) fs.cpSync(dir, next, { recursive: true })
  fs.cpSync(from, next, { recursive: true, force: true })
  fs.writeFileSync(path.join(next, EXAM_FILE), `${JSON.stringify(exam, null, 2)}\n`)
  fs.writeFileSync(path.join(next, 'stored.json'), `${JSON.stringify({ feature, storedAt: Date.now(), repo: run.safeRealpath(mainRoot) })}\n`)
  if (stored) {
    fs.rmSync(previous, { recursive: true, force: true })
    fs.renameSync(dir, previous)
  }
  fs.renameSync(next, dir)
  clearExamCarry(dataDir, mainRoot, feature)
  if (move) fs.rmSync(from, { recursive: true, force: true })
  return { feature, dir, tests: exam.tests.length }
}

// Resolves the checkout's exam source, retaining the old folder as a fallback. It adds to a stored exam unless
// replace is set.
function storeCheckout(cwd, feature, from = null, { replace = false } = {}) {
  const { worktree, mainRoot } = repoPaths(cwd)
  const current = path.join(worktree, EXAM_DIR)
  const source = from === null
    ? (fs.existsSync(current) ? current : path.join(worktree, '.aether-exam'))
    : path.resolve(cwd, from)
  return store(mainRoot, feature, source, { move: from === null, merge: !replace, replace })
}

function collectFiles(root, prefix = '') {
  const files = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...collectFiles(path.join(root, entry.name), rel))
    else if (entry.isFile() && rel !== EXAM_FILE) files.push(rel)
  }
  return files
}

// Read-only inventory of test files under examDir, marked by whether readExam indexes them.
function inventory(examDir) {
  if (!fs.existsSync(examDir) || !fs.statSync(examDir).isDirectory()) return []
  const indexed = new Set()
  try {
    const exam = readExam(examDir)
    if (Array.isArray(exam?.tests)) {
      for (const t of exam.tests) {
        if (!Array.isArray(t?.files)) continue
        for (const f of t.files) {
          if (typeof f === 'string') indexed.add(f.replace(/\\/g, '/').replace(/^\.\//, ''))
        }
      }
    }
  } catch {
    // Missing or invalid exam.json leaves all discovered files unmarked.
  }
  return collectFiles(examDir)
    .sort((a, b) => a.localeCompare(b))
    .map((file) => ({ path: file, inIndex: indexed.has(file) }))
}

// Read-only recovery of checkout .aether/exam/ tests for feature without touching disk or store.
function recoverCheckout(cwd, feature) {
  assertFeature(feature)
  const { worktree } = repoPaths(cwd)
  return { feature, tests: inventory(path.join(worktree, EXAM_DIR)) }
}

// Read-only list of stored exam test ids and criteria for feature; empty when no exam is stored.
function idsCheckout(cwd, feature, { dataDir = null } = {}) {
  assertFeature(feature)
  const { mainRoot } = repoPaths(cwd)
  const dir = resolveExamDir(mainRoot, feature, dataDir)
  if (!dir) return { feature, tests: [] }
  const exam = readExam(dir)
  const problem = examProblem(exam, dir)
  if (problem) throw new Error('stored exam inventory is invalid')
  // Expose only the relative names needed to avoid collisions when extending a test.
  const tests = exam.tests.map(({ id, criterion, files }) => ({ id, criterion, ...(files.length ? { files } : {}) }))
  return { feature, tests }
}

// An exam is stored, so no session still needs the Examiner's offer of this feature.
function clearExamCarry(dataDir, mainRoot, feature) {
  const root = path.join(dataDir, 'exam-carry', repoKey(mainRoot))
  if (!fs.existsSync(root)) return
  const name = path.basename(feature)
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    fs.rmSync(path.join(root, entry.name, name), { recursive: true, force: true })
  }
}

// The stored exams of a repository, by feature across sharedDir and legacy installDirs.
function list(mainRoot, { dataDir = null } = {}) {
  const byFeature = new Map()
  for (const base of run.sharedReadDirs(process.env, dataDir || null)) {
    const root = path.join(base, 'exams', repoKey(mainRoot))
    if (!fs.existsSync(root)) continue
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.endsWith(PREV_SUFFIX) || entry.name.endsWith(NEXT_SUFFIX)) continue
      const feature = `specs/${entry.name}`
      if (byFeature.has(feature)) continue
      const dir = path.join(root, entry.name)
      let tests = null
      try {
        tests = readExam(dir).tests.length
      } catch {
        tests = null
      }
      byFeature.set(feature, { feature, dir, tests })
    }
  }
  return [...byFeature.values()].sort((a, b) => a.feature.localeCompare(b.feature))
}

function tail(text) {
  const s = String(text || '')
  return s.length > OUTPUT_CHARS ? s.slice(-OUTPUT_CHARS) : s
}

function runTest(command, cwd, timeoutSeconds) {
  const r = runShell(command, { cwd, timeoutMs: timeoutSeconds * 1000, maxBuffer: 16 * 1024 * 1024 })
  const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGKILL')
  return { exitCode: r.status, timedOut, output: tail(`${r.stdout || ''}${r.stderr || ''}`) }
}

// Runs feature's exam on ref, in a disposable worktree that gets the exam's files under .aether/exam/.
// Every test runs; one that fails runs once more. ok is true when no test failed.
function runExam(cwd, feature, { ref = 'HEAD', dataDir = null, timeoutSeconds = TEST_TIMEOUT_SECONDS } = {}) {
  const { mainRoot, gitCommonDir } = repoPaths(cwd)
  const dir = resolveExamDir(mainRoot, feature, dataDir)
  if (!dir) throw new Error(`no exam is stored for ${feature}`)
  const exam = readExam(dir)
  const commit = git(['rev-parse', '--verify', `${ref}^{commit}`], cwd, { allowFail: true })
  if (commit.status !== 0) throw new Error(`${ref} is not a commit`)
  run.ensureExcluded(gitCommonDir)
  const worktree = path.join(run.examCopiesDir(mainRoot), `${path.basename(feature)}-${run.newRunId()}`)
  fs.mkdirSync(path.dirname(worktree), { recursive: true })
  git(['worktree', 'add', '-q', '--detach', worktree, commit.stdout], cwd)
  try {
    const target = path.join(worktree, EXAM_DIR)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(dir, target, { recursive: true })
    if (exam.tests.some((t) => t.command.includes('.aether-exam/'))) {
      fs.cpSync(dir, path.join(worktree, '.aether-exam'), { recursive: true })
    }
    const tests = []
    for (const t of exam.tests) {
      const first = runTest(t.command, worktree, timeoutSeconds)
      let status = first.exitCode === 0 ? 'pass' : 'fail'
      let last = first
      if (status === 'fail' && !first.timedOut) {
        last = runTest(t.command, worktree, timeoutSeconds)
        if (last.exitCode === 0) status = 'flaky'
      }
      const entry = { id: t.id, criterion: t.criterion, status, exitCode: last.exitCode }
      if (first.timedOut) entry.timedOut = true
      if (status !== 'pass') entry.output = (status === 'flaky' ? first : last).output
      tests.push(entry)
    }
    const count = (status) => tests.filter((t) => t.status === status).length
    return { feature, ref, commit: commit.stdout, ok: count('fail') === 0, passed: count('pass'), failed: count('fail'), flaky: count('flaky'), tests, notes: exam.notes }
  } finally {
    git(['worktree', 'remove', '--force', worktree], mainRoot, { allowFail: true })
    fs.rmSync(worktree, { recursive: true, force: true })
    git(['worktree', 'prune'], mainRoot, { allowFail: true })
  }
}

module.exports = { EXAM_DIR, EXAM_FILE, repoKey, examDir, resolveExamDir, examProblem, store, storeCheckout, inventory, recoverCheckout, idsCheckout, list, runExam }
