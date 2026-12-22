'use strict'

// Unit worktrees: create, package for review, merge, remove and sweep. The sweep also stops the
// processes of lane calls and removes the copies they leave.
// Family: none.
// Only paths under <repo>/.aether/ and branches under aether/ are touched.
// Git's worktree registry is never pruned as a whole: Aether removes only its own entries, by path.

const fs = require('node:fs')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { git, repoPaths, currentBranch, head } = require('./git.js')
const { ownsCover } = require('./globs.js')
const run = require('./run.js')
const { swarmJob } = require('./lessons-cases.js')
const { recordDelivery } = require('./lessons-delivery.js')
const { killGroup, killMarked } = require('./lanes.js')
const { judge } = require('./baseline.js')
const common = require('./common.js')
const { exists, nulEntries, pidAlive: processAlive, sleepSync, walkNoFollow } = common
const { stampDue, writeStamp, STAMP_INTERVAL_MS: SWEEP_STALE_INTERVAL_MS } = require('./tree-clean.js')
const { recordTiming } = require('./run-timings.js')
const { readMark } = require('./session.js')
const { processState } = require('./continuity-store.js')

// Commit shape accepted by adoptUnit and deliverFix: a hex id or branch-like name, never a leading dash.
const COMMIT_SHAPE = /^[0-9A-Za-z][0-9A-Za-z._/-]*$/

function loadGraph(mainRoot, runId) {
  run.assertRunId(runId)
  const file = path.join(run.runDir(mainRoot, runId), 'graph.json')
  if (!fs.existsSync(file)) throw new Error(`run ${runId} has no graph.json; compile the plan first`)
  return run.readJson(file)
}

// The run's graph with the units of every launch: graph.json holds only the units of the last one (issue #111).
function loadRunGraph(mainRoot, runId) {
  const graph = loadGraph(mainRoot, runId)
  return { ...graph, tasks: { ...run.readUnits(run.runDir(mainRoot, runId)), ...graph.tasks } }
}

function isInside(target, root) {
  const rel = path.relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function assertInside(target, root) {
  if (!isInside(target, root)) throw new Error(`refusing to touch ${target}: it is outside ${root}`)
}

// Unit worktrees live in <repo>/.aether/worktrees/<run>/<task>.
function unitsDir(mainRoot) {
  return path.join(run.aetherDir(mainRoot), 'worktrees')
}

// A read-only lane role's disposable copies live under .aether/worktrees/lanes/.
function laneCopiesRoot(mainRoot) {
  return run.laneCopiesDir(mainRoot)
}


function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

function branchExists(mainRoot, branch) {
  return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], mainRoot, { allowFail: true }).status === 0
}

function unitBase(mainRoot, graph, branch) {
  return git(['merge-base', graph.integration.branch, branch], mainRoot).stdout
}


// Every worktree in git's registry, including entries whose directory is gone.
function registeredWorktrees(mainRoot) {
  const out = git(['worktree', 'list', '--porcelain', '-z'], mainRoot, { raw: true }).stdout
  return nulEntries(out)
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length))
}

// The registered worktrees under .aether/worktrees/, or under .aether/worktrees/<run>/ for one run.
function aetherWorktrees(mainRoot, runId = null) {
  const root = runId ? run.worktreesDir(mainRoot, runId) : unitsDir(mainRoot)
  return registeredWorktrees(mainRoot).filter((worktree) => {
    const id = path.relative(unitsDir(mainRoot), worktree).split(path.sep)[0]
    return isInside(worktree, root) && run.isRunId(id)
  })
}

// True when `dir` is itself the root of a git worktree. In any other directory of the repository,
// git commands would act on the enclosing checkout instead.
function isWorktreeRoot(dir) {
  if (!isDirectory(dir)) return false
  const top = git(['rev-parse', '--show-toplevel'], dir, { allowFail: true })
  return top.status === 0 && top.stdout === fs.realpathSync(dir)
}

// Uncommitted and untracked files of a unit worktree. A rename lists both of its paths.
function uncommittedFiles(worktree) {
  const status = git(['status', '--porcelain', '-z', '--untracked-files=all'], worktree, { raw: true })
  const entries = nulEntries(status.stdout)
  const files = []
  for (let i = 0; i < entries.length; i++) {
    const [x, y] = entries[i]
    files.push(entries[i].slice(3))
    // A rename or a copy is followed by its source path.
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && i + 1 < entries.length) files.push(entries[++i])
  }
  return files
}

// spec 066 R14: the manifest of a unit, written at compile: the rules its brief carries (delivered) and the rules the limits left out.
function lessonManifestPath(runDir, taskId) {
  return path.join(runDir, 'lessons', `${taskId}.json`)
}

// spec 066 R13 to R15: the brief reaches the unit at ensure, and each of its rules is recorded as a delivery of the run's job. A run
// compiled before the manifest existed has none, so nothing is recorded for it.
function recordSwarmDelivery(mainRoot, runId, taskId) {
  const manifest = common.parseJson(common.readTextOrEmpty(lessonManifestPath(run.runDir(mainRoot, runId), taskId)))
  if (!manifest || typeof manifest !== 'object') return
  const job = swarmJob(runId)
  const lines = [
    ...(Array.isArray(manifest.delivered) ? manifest.delivered : []).map((lesson) => ({ job, task: taskId, lesson, state: 'delivered', via: 'swarm' })),
    ...(Array.isArray(manifest.omitted) ? manifest.omitted : []).map((lesson) => ({ job, task: taskId, lesson, state: 'omitted', via: 'swarm' })),
  ]
  recordDelivery(mainRoot, lines)
}

function advanceUnit(worktree, integration) {
  if (git(['merge-base', '--is-ancestor', integration, 'HEAD'], worktree, { allowFail: true }).status === 0) return {}
  const merging = () => git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], worktree, { allowFail: true }).status === 0
  if (merging()) throw new Error('cannot advance unit branch: a merge is already in progress')

  // Let Git decide which local edits block the merge, including renames and directory collisions.
  const result = spawnSync('git', ['-c', 'merge.autostash=false', 'merge', '--no-edit', '--no-overwrite-ignore', integration], {
    cwd: worktree, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status === 0) return { advanced: true }
  const conflicts = nulEntries(git(['diff', '--name-only', '--diff-filter=U', '-z'], worktree, { raw: true }).stdout)
  if (merging()) {
    git(['merge', '--abort'], worktree)
    if (conflicts.length) return { conflict: conflicts.sort() }
  }
  const blockers = [...result.stderr.matchAll(/^(?:\t| {2})(.+)$/gm)].map((match) => match[1])
  if (blockers.length) {
    const local = uncommittedFiles(worktree)
    const files = blockers.flatMap((blocker) => {
      const matches = local.filter((file) => file === blocker || file.startsWith(`${blocker}/`))
      return matches.length ? matches : [blocker]
    })
    return { conflict: [...new Set(files)].sort() }
  }
  throw new Error(`cannot advance unit branch: ${result.stderr || result.stdout}`)
}

function ensure(cwd, runId, taskId) {
  run.assertRunId(runId)
  run.assertTaskId(taskId)
  const { mainRoot, gitCommonDir } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  if (!graph.tasks[taskId]) throw new Error(`${taskId} is not in run ${runId}`)
  const integrationTip = verifiedUnitBase(mainRoot, graph, runId)
  return ensureUnit(mainRoot, gitCommonDir, graph, runId, taskId, integrationTip)
}

function verifiedUnitBase(mainRoot, graph, runId) {
  const file = mergeLockFile(mainRoot, runId)
  const read = (exclusive) => readUnitBase(mainRoot, graph, runId, exclusive)
  const markedBase = read(false)
  if (markedBase) return markedBase

  let acquired = false
  try {
    return withMergeLock(file, () => {
      acquired = true
      return read(true)
    }, { retries: 10, requireRelease: true })
  } catch (err) {
    if (acquired || err.message !== MERGE_LOCK_BUSY) throw err
    // A merge may have published its marker while ensure was waiting for the lock.
    const base = read(false)
    if (base) return base
    throw err
  }
}

function readUnitBase(mainRoot, graph, runId, exclusive) {
  const markers = () => markerTaskIds(mainRoot, runId)
    .map((id) => [id, markerRecord(mainRoot, runId, id, { raw: true })])
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const pending = markers()
      if (!exclusive && (pending.length === 0 || !isFreshLock(readMergeLock(mergeLockFile(mainRoot, runId))))) return null
      const ref = `refs/heads/${graph.integration.branch}`
      const integration = git(['show-ref', '--verify', '--hash', ref], mainRoot, { allowFail: true })
      const tip = integration.status === 0 ? integration.stdout : null
      if (JSON.stringify(pending) !== JSON.stringify(markers())) continue
      if (tip && pending.length === 0) return tip
      if (tip && pending.length === 1) {
        const [id, raw] = pending[0]
        const base = markerUnitBase(mainRoot, runId, id, raw, tip)
        if (base) return base
      }
      break
    } catch (err) {
      // The marker directory or an entry can vanish while the merge clears it.
      if (err.code !== 'ENOENT') throw err
    }
  }
  throw new Error('integration has unverified state without a proven base; retry ensure after recovery')
}

function markerUnitBase(mainRoot, runId, taskId, raw, tip) {
  let marker
  try { marker = JSON.parse(raw) } catch { return null }
  if (!marker) return null
  const { before, commit } = marker
  const isSha = (value) => typeof value === 'string' && value.length === tip.length && /^[0-9a-f]+$/.test(value)
  if (before != null && !isSha(before)) return null
  if (commit != null && !isSha(commit)) return null
  if (!before && !commit) return null

  const branch = run.unitBranch(runId, taskId)
  const ref = `refs/heads/${branch}`
  const subject = `Merge ${branch}`
  const mergeParent = (sha) => {
    const result = git(['show', '-s', '--format=%P%n%s', sha], mainRoot, { allowFail: true })
    if (result.status !== 0) return null
    const [parents, actualSubject] = result.stdout.split('\n')
    const [first, second, extra] = parents.split(' ')
    if (!second || extra || actualSubject !== subject) return null
    const unitTip = git(['show-ref', '--verify', '--hash', ref], mainRoot, { allowFail: true })
    if (unitTip.status !== 0) return null
    if (unitTip.stdout === second) return first
    // A relaunch can move the unit's tip. Its branch reflog can still identify
    // the exact merged tip, even when the current tip includes other branches.
    const tips = git(['reflog', 'show', '--format=%H', ref], mainRoot, { allowFail: true })
    return tips.status === 0 && tips.stdout.split('\n').includes(second) ? first : null
  }

  const base = commit ? mergeParent(commit) : before
  if (!base || (before && base !== before)) return null
  // Before the merge commit, or just after rollback, the branch is at the recorded base.
  if (tip === base) return before ? base : null

  // The first commit after the base on the captured first-parent chain must be this unit's merge.
  const history = git(['rev-list', '--first-parent', '--reverse', `${base}..${tip}`], mainRoot, { allowFail: true })
  if (history.status !== 0 || !history.stdout) return null
  const first = history.stdout.split('\n')[0]
  if (commit) return first === commit ? base : null
  return mergeParent(first) === base ? base : null
}

function ensureUnit(mainRoot, gitCommonDir, graph, runId, taskId, integrationTip) {
  run.ensureExcluded(gitCommonDir)
  const worktree = run.unitWorktree(mainRoot, runId, taskId)
  const branch = run.unitBranch(runId, taskId)
  if (exists(worktree)) {
    if (registeredWorktrees(mainRoot).includes(worktree)) {
      // Work an earlier attempt left uncommitted is committed on the branch before the worktree is handed back.
      const validRoot = isWorktreeRoot(worktree)
      const { committed } = validRoot ? commitOwnedWork(worktree, graph.tasks[taskId], taskId) : { committed: [] }
      recordSwarmDelivery(mainRoot, runId, taskId)
      return { path: worktree, branch, created: false, salvaged: committed.length > 0, ...(validRoot ? advanceUnit(worktree, integrationTip) : {}) }
    }
    if (exists(path.join(worktree, '.git'))) {
      throw new Error(`refusing to remove ${worktree}: it has a .git entry but git does not list it as a worktree`)
    }
    // A leftover directory that is not a worktree.
    assertInside(worktree, unitsDir(mainRoot))
    fs.rmSync(worktree, { recursive: true, force: true })
  }
  fs.mkdirSync(path.dirname(worktree), { recursive: true })
  // --force also reuses a registry entry of this path whose directory was deleted by hand.
  const reused = branchExists(mainRoot, branch)
  if (reused) git(['worktree', 'add', '--force', worktree, branch], mainRoot)
  else git(['worktree', 'add', '--force', '-b', branch, worktree, integrationTip], mainRoot)
  fs.mkdirSync(run.tmpDir(worktree), { recursive: true })
  recordSwarmDelivery(mainRoot, runId, taskId)
  return { path: worktree, branch, created: true, salvaged: false, ...(reused ? advanceUnit(worktree, integrationTip) : {}) }
}

// Commits on the unit's branch what the task owns among the worktree's uncommitted files, and names the
// rest in `left`, uncommitted: the merge's ownership check is the judge of those. `worktree` must be a
// worktree root (isWorktreeRoot), or git would act on the enclosing checkout.
function commitOwnedWork(worktree, task, taskId) {
  const pending = uncommittedFiles(worktree)
  const committed = pending.filter((file) => ownsCover(file, task.owns, task.generated))
  const left = pending.filter((file) => !committed.includes(file))
  if (committed.length > 0) {
    // -A with paths also stages a deletion. Without an identity of its own, the repository's commit would fail.
    git(['--literal-pathspecs', 'add', '-A', '--', ...committed], worktree)
    const identity = git(['config', 'user.email'], worktree, { allowFail: true }).stdout === '' ? ['-c', 'user.name=Aether', '-c', 'user.email=aether@localhost'] : []
    // Conservar en el índice los cambios ya preparados que no pertenecen a esta unidad.
    git([...identity, '--literal-pathspecs', 'commit', '--only', '--no-verify', '-q', '-m', `aether: ${taskId} work saved without its report`, '--', ...committed], worktree)
  }
  return { committed, left }
}

// Added lines that suggest unfinished work: a focused or skipped test, a TODO, a FIXME, a stub. TODO and
// FIXME count only in capitals, so prose such as the Spanish "todo" is not flagged.
const FLAG = /\.only\(|\.skip\(|\bTODO\b|\bFIXME\b|[Nn]ot [Ii]mplemented|NotImplemented/
const MAX_FLAGS = 50
const MAX_FLAG_LENGTH = 160

// The flagged added lines of base..tip, as `- <file>:<line in the new file>: <text>`.
function flaggedLines(mainRoot, base, tip) {
  // --no-prefix keeps file names as they are, and --no-color keeps the parsed text free of escapes.
  const out = git(['-c', 'core.quotePath=false', 'diff', '-U0', '--no-prefix', '--no-color', `${base}..${tip}`], mainRoot).stdout
  const flags = []
  let file = ''
  let line = 0
  let inHunk = false
  for (const text of out.split('\n')) {
    if (text.startsWith('diff --git ')) {
      inHunk = false
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (hunk) {
      inHunk = true
      line = Number(hunk[1])
      continue
    }
    // Before the first hunk, +++ names the file. Inside a hunk, a line that starts with + is content,
    // even one that starts with +++.
    if (!inHunk) {
      if (text.startsWith('+++ ')) file = text.slice(4) === '/dev/null' ? '' : text.slice(4).replace(/\t$/, '')
      continue
    }
    if (text.startsWith('+')) {
      const added = text.slice(1)
      if (FLAG.test(added)) flags.push(`- ${file}:${line}: ${added.trim().slice(0, MAX_FLAG_LENGTH)}`)
      line++
    } else if (text.startsWith(' ')) {
      line++
    }
  }
  return flags
}

// The Flags section of a package, or no lines when there is nothing to flag.
function flagsSection(flags) {
  if (flags.length === 0) return []
  const shown = flags.slice(0, MAX_FLAGS)
  if (flags.length > MAX_FLAGS) shown.push(`- ... and ${flags.length - MAX_FLAGS} more`)
  return ['## Flags', ...shown, '']
}

// Writes runDir/packages/<name>.diff for a reviewer: commits, stat, flags and diff of base..tip.
function writePackage(mainRoot, runId, name, title, base, tip) {
  const range = `${base}..${tip}`
  const text = [
    `# Review package: ${title}`,
    `Base: ${base}`,
    `Head: ${git(['rev-parse', tip], mainRoot).stdout}`,
    '',
    '## Commits',
    git(['log', '--oneline', range], mainRoot).stdout,
    '',
    '## Stat',
    git(['diff', '--stat', range], mainRoot).stdout,
    '',
    ...flagsSection(flaggedLines(mainRoot, base, tip)),
    '## Diff',
    git(['diff', '-U10', range], mainRoot).stdout,
    '',
  ].join('\n')
  const file = path.join(run.runDir(mainRoot, runId), 'packages', `${name}.diff`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

function diffPackage(cwd, runId, taskId) {
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  const branch = run.unitBranch(runId, taskId)
  const base = unitBase(mainRoot, graph, branch)
  return { path: writePackage(mainRoot, runId, taskId, `${taskId} (${branch})`, base, branch), base }
}

// A unit whose implementer ended without its report may still hold the work (issue 003). This commits what
// the task owns that the attempt left uncommitted, and writes the package its supervisor reviews. A file outside
// Owns is left where it is and named: the merge's ownership check is the judge of those, not this command.
function salvageUnit(cwd, runId, taskId) {
  run.assertRunId(runId)
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadRunGraph(mainRoot, runId)
  const task = graph.tasks[taskId]
  if (!task) throw new Error(`${taskId} is not in run ${runId}`)
  const worktree = run.unitWorktree(mainRoot, runId, taskId)
  const branch = run.unitBranch(runId, taskId)
  const nothing = { salvaged: false, files: [], committed: [], left: [], head: null, package: null }
  if (!branchExists(mainRoot, branch) || !isWorktreeRoot(worktree)) return { ...nothing, reason: 'no-worktree' }
  const { committed, left } = commitOwnedWork(worktree, task, taskId)
  const files = changedFiles(mainRoot, unitBase(mainRoot, graph, branch), branch)
  if (files.length === 0) return { ...nothing, committed, left }
  const { path: packagePath } = diffPackage(cwd, runId, taskId)
  return { salvaged: true, files, committed, left, head: git(['rev-parse', branch], mainRoot).stdout, package: packagePath }
}

// Records a unit the Lead integrated by hand (issue 005), so that the report and finalize agree with the branch.
// The commit must be in the integration branch: this command believes no one's word about the work itself.
function adoptUnit(cwd, runId, taskId, { commit, reason } = {}) {
  run.assertRunId(runId)
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  if (!graph.tasks[taskId]) throw new Error(`${taskId} is not in run ${runId}`)
  if (typeof commit !== 'string' || commit === '') throw new Error('adopt needs --commit <sha>, the commit of the integration branch that holds the unit')
  if (typeof reason !== 'string' || reason.trim() === '') throw new Error('adopt needs --reason <why the unit was integrated by hand>')
  const resolved = COMMIT_SHAPE.test(commit) ? git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], mainRoot, { allowFail: true }) : null
  if (!resolved || resolved.status !== 0) throw new Error(`${commit} is not a commit of this repository`)
  const sha = resolved.stdout
  if (git(['merge-base', '--is-ancestor', sha, graph.integration.branch], mainRoot, { allowFail: true }).status !== 0) {
    throw new Error(`${sha.slice(0, 10)} is not in the integration branch ${graph.integration.branch}`)
  }
  // Adopting would count the unit merged while its tests did not pass (issue #2). The marker stays,
  // and the Lead settles the merge before recording the unit by hand.
  const marked = unverifiedCommit(mainRoot, graph, runId, taskId)
  const marker = markerRecord(mainRoot, runId, taskId)
  if (marked || (marker && !marker.commit && !marker.before)) {
    const commitMsg = marked ? `its merge commit ${marked}` : 'an unknown merge commit'
    throw new Error(`${taskId} is unverified: ${commitMsg} is on the integration branch and its tests did not pass. Settle that merge before adopting the unit`)
  }
  const file = path.join(run.runDir(mainRoot, runId), 'adopted.json')
  const adopted = exists(file) ? run.readJson(file) : {}
  adopted[taskId] = { commit: sha, reason: reason.trim(), at: new Date().toISOString() }
  run.writeJson(file, adopted)
  return { adopted: true, task: taskId, commit: sha, reason: adopted[taskId].reason, units: Object.keys(adopted).sort() }
}

// The marker a merge leaves in the run directory while its tests have not finished (issue #2).
// It is written with no commit before `git merge`, and filled in with the merge commit after.
// The mod kills the process at 600 s. A kill during the merge, or between the merge and the fill,
// still leaves the marker; status then says the unit is not merged. The file names that merge
// commit once it exists, so a rerun settles this unit and not an earlier one.
function unverifiedMarker(mainRoot, runId, taskId) {
  return path.join(run.runDir(mainRoot, runId), 'unverified', `${taskId}.json`)
}

// `before` is the integration tip the merge is about to be made on. It is recorded on the
// first write and preserved when the commit is filled in. A fallback matches only a merge
// with that first parent, so it cannot take an older verified merge of the unit (issue #2).
function writeUnverifiedMarker(mainRoot, runId, taskId, commit, before = null) {
  const file = unverifiedMarker(mainRoot, runId, taskId)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const body = { commit: commit || null }
  if (before) body.before = before
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`)
  fs.renameSync(tmp, file)
}

function clearUnverifiedMarker(mainRoot, runId, taskId) {
  const file = unverifiedMarker(mainRoot, runId, taskId)
  fs.rmSync(file, { force: true })
  // The directory stays while another unit's marker is in it.
  try {
    fs.rmdirSync(path.dirname(file))
  } catch {
    // Not empty, or already gone.
  }
}

// The marker's record, or null when there is no file. A kill can leave a half-written file;
// that still counts as a marker, with no commit of its own.
function markerRecord(mainRoot, runId, taskId, { raw = false } = {}) {
  const file = unverifiedMarker(mainRoot, runId, taskId)
  if (raw) return fs.readFileSync(file, 'utf8')
  if (!exists(file)) return null
  try {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'))
    const commit = typeof marker?.commit === 'string' && marker.commit !== '' ? marker.commit : null
    const before = typeof marker?.before === 'string' && marker.before !== '' ? marker.before : null
    return { commit, before }
  } catch {
    return { commit: null, before: null }
  }
}

function commitOnBranch(mainRoot, graph, commit) {
  if (!commit) return false
  return git(['merge-base', '--is-ancestor', commit, graph.integration.branch], mainRoot, { allowFail: true }).status === 0
}

// The merge commit of `branch` still on the integration branch, found by its subject, or null.
// Topological order, not commit dates: a marker written before the fill has no commit of its own,
// and the history is the only record, including when the unit branch itself is gone.
// Only a merge whose first parent is `before` counts. The first `Merge <branch>` in the history
// is the wrong commit when that unit was already merged and verified and a later merge was killed
// before it committed (issue #2). Without `before` there is nothing to match.
function mergeSubjectCommit(mainRoot, graph, branch, before) {
  const wanted = fullCommit(mainRoot, before)
  if (!wanted) return null
  const log = git(['log', '--topo-order', '--format=%H %s', graph.integration.branch], mainRoot, { allowFail: true })
  if (log.status !== 0 || log.stdout === '') return null
  const subject = `Merge ${branch}`
  for (const line of log.stdout.split('\n')) {
    const space = line.indexOf(' ')
    if (space === -1 || line.slice(space + 1) !== subject) continue
    const sha = line.slice(0, space)
    const parent = git(['rev-parse', '--verify', '--quiet', `${sha}^1`], mainRoot, { allowFail: true })
    if (parent.status === 0 && parent.stdout === wanted) return sha
  }
  return null
}

// The full sha of `commit`, or null when it is not a commit of this repository.
function fullCommit(mainRoot, commit) {
  if (!commit) return null
  const resolved = git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], mainRoot, { allowFail: true })
  return resolved.status === 0 ? resolved.stdout : null
}

// The merge commit a marker still has on the integration branch, or null when the marker is
// absent or its commit is not on that branch. A marker with no commit yet is that commit when
// `Merge <branch>` is on the branch, and no merge at all when it is not (issue #2, decision A77).
function unverifiedCommit(mainRoot, graph, runId, taskId) {
  const marker = markerRecord(mainRoot, runId, taskId)
  if (!marker) return null
  if (marker.commit) {
    const sha = fullCommit(mainRoot, marker.commit)
    return sha && commitOnBranch(mainRoot, graph, sha) ? sha : null
  }
  const found = mergeSubjectCommit(mainRoot, graph, run.unitBranch(runId, taskId), marker.before)
  return found && commitOnBranch(mainRoot, graph, found) ? found : null
}

// Whether a unit's branch is already in the integration branch, from the git history alone
// (issue 002): the workflow asks this when a merge's own output was unreadable, instead of
// trusting captured output as the only evidence of the merge. `commit` is the first merge
// commit on the integration branch that took the unit in, or the unit's tip when there is none.
// A marker whose merge commit is still on the integration branch (issue #2) is asked first:
// `merged` is false and `unverified` is true whatever the unit branch's tip is, and even when
// that branch is gone, until a rerun keeps the commit or resets it.
function unitStatus(cwd, runId, taskId) {
  run.assertRunId(runId)
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadRunGraph(mainRoot, runId)
  if (!graph.tasks[taskId]) throw new Error(`${taskId} is not in run ${runId}`)
  const branch = run.unitBranch(runId, taskId)
  const exists = branchExists(mainRoot, branch)
  const tip = exists ? git(['rev-parse', branch], mainRoot).stdout : null
  const marker = markerRecord(mainRoot, runId, taskId)
  if (marker) {
    const marked = unverifiedCommit(mainRoot, graph, runId, taskId)
    if (marked) return { merged: false, unverified: true, commit: marked, branch: exists ? branch : null, head: tip }
    // A marker that is unreadable or has neither commit nor before is unverified with unknown commit:
    if (!marker.commit && !marker.before) {
      return { merged: false, unverified: true, commit: null, branch: exists ? branch : null, head: tip }
    }
  }
  if (!exists) return { merged: false, branch: null, commit: null }
  // A branch with no change of its own since the run's base is an ancestor of everything
  // and merged nothing. (unitBase cannot say this: after a merge it is the branch's tip.)
  const own = changedFiles(mainRoot, graph.integration.base, branch)
  // A branch made after another unit's merge starts on the integration branch's own line with no commit of its own: it
  // merged nothing, whatever the base-to-tip diff holds. A merged unit's tip is the second parent of its merge commit.
  const line = git(['rev-list', '--first-parent', graph.integration.branch], mainRoot, { allowFail: true }).stdout.split('\n')
  if (own.length === 0 || line.includes(tip) || !isMerged(mainRoot, graph, branch)) return { merged: false, branch, commit: null, head: tip }
  const merges = git(['rev-list', '--merges', '--reverse', `${branch}..${graph.integration.branch}`], mainRoot, { allowFail: true }).stdout
  const commit = merges === '' ? tip : merges.split('\n')[0]
  return { merged: true, branch, commit, head: tip }
}

// The ids of a run's graph, in task number order.
function taskIdsInOrder(graph) {
  return Object.keys(graph.tasks).sort((a, b) => graph.tasks[a].number - graph.tasks[b].number)
}

// The task ids that have a marker file. The graph is the wrong list: a relaunch with --only, or a
// unit the Lead adopted, drops tasks from it, and a live marker of one of those would be invisible
// (issue #2). The file name is the task id. A name that is not a task id is ignored.
function markerTaskIds(mainRoot, runId) {
  const dir = path.join(run.runDir(mainRoot, runId), 'unverified')
  if (!isDirectory(dir)) return []
  const ids = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const taskId = name.slice(0, -'.json'.length)
    try {
      run.assertTaskId(taskId)
    } catch {
      continue
    }
    const file = path.join(dir, name)
    if (!fs.statSync(file).isFile()) continue
    ids.push(taskId)
  }
  return ids.sort((a, b) => Number(a.slice('task-'.length)) - Number(b.slice('task-'.length)))
}

// Markers whose commit is still on the integration branch. Deleting the run directory would drop
// the only record that those commits are untested, and they would then count as merged (issue #2).
function liveUnverified(mainRoot, runId) {
  const graphFile = path.join(run.runDir(mainRoot, runId), 'graph.json')
  const graph = orEmpty(() => run.readJson(graphFile), null)
  if (!graph || !graph.integration || !graph.integration.branch || !branchExists(mainRoot, graph.integration.branch)) {
    return markerTaskIds(mainRoot, runId).map((task) => ({ task, commit: null }))
  }
  const live = []
  for (const taskId of markerTaskIds(mainRoot, runId)) {
    const marker = markerRecord(mainRoot, runId, taskId)
    if (!marker) continue
    if (!marker.commit && !marker.before) {
      live.push({ task: taskId, commit: null })
      continue
    }
    const commit = orEmpty(() => unverifiedCommit(mainRoot, graph, runId, taskId), null)
    if (commit) live.push({ task: taskId, commit })
  }
  return live
}

// The value read() returns, or `fallback` when it throws: a source that fails adds nothing.
function orEmpty(read, fallback) {
  try {
    return read()
  } catch {
    return fallback
  }
}

// The units of a run already in the integration branch, in task order. A merged unit's branch may
// have been removed since, so three sources count: what unitStatus sees on a branch that is still
// there, the integration branch's merge commits named `Merge aether/<run>/<task>`, and the units
// the Lead adopted by hand. A unit whose tests were cut (issue #2) is in that history and is not
// counted: its marker is still there. A unit the Lead adopted still counts. Only units of the run are counted,
// those of every launch (issue #111), not only those of the last launch's graph.
function mergedUnits(cwd, runId) {
  const { mainRoot } = repoPaths(cwd)
  const graph = loadRunGraph(mainRoot, runId)
  const ids = taskIdsInOrder(graph)
  const merged = new Set()
  // A marker whose commit is on the integration branch is not merged, whether or not the unit
  // branch's tip is an ancestor and whether or not the branch is still there (issue #2).
  const unverified = (taskId) => {
    const marker = markerRecord(mainRoot, runId, taskId)
    if (!marker) return false
    if (!marker.commit && !marker.before) return true
    return unverifiedCommit(mainRoot, graph, runId, taskId) !== null
  }
  for (const taskId of ids) {
    if (unverified(taskId)) continue
    if (orEmpty(() => unitStatus(mainRoot, runId, taskId).merged, false)) merged.add(taskId)
  }
  const subjects = orEmpty(() => {
    const log = git(['log', '--format=%s', graph.integration.branch], mainRoot, { allowFail: true })
    return log.status === 0 ? new Set(log.stdout.split('\n')) : new Set()
  }, new Set())
  for (const taskId of ids) {
    if (unverified(taskId)) continue
    if (subjects.has(`Merge ${run.unitBranch(runId, taskId)}`)) merged.add(taskId)
  }
  const adoptedFile = path.join(run.runDir(mainRoot, runId), 'adopted.json')
  const adopted = orEmpty(() => (exists(adoptedFile) ? Object.keys(run.readJson(adoptedFile)) : []), [])
  for (const taskId of adopted) if (ids.includes(taskId)) merged.add(taskId)
  return ids.filter((taskId) => merged.has(taskId))
}

// Saves a run's work where it outlives its worktrees: for each unit not merged yet, salvageUnit
// commits on the unit's branch what its Owns covers and names the rest in `left`, uncommitted. A
// merged unit is recorded as it is. Writes <runDir>/saved.json. It removes no worktree and pushes
// nothing.
function saveRun(cwd, runId, { now = new Date() } = {}) {
  const { mainRoot } = repoPaths(cwd)
  // The units of every launch, not only those of the last one (issue #113).
  const graph = loadRunGraph(mainRoot, runId)
  const merged = new Set(mergedUnits(mainRoot, runId))
  const units = taskIdsInOrder(graph).map((taskId) => {
    const branch = run.unitBranch(runId, taskId)
    const tip = () => (branchExists(mainRoot, branch) ? git(['rev-parse', branch], mainRoot).stdout : null)
    if (merged.has(taskId)) {
      const head = tip() || unitStatus(mainRoot, runId, taskId).commit || null
      return { task: taskId, branch, head, merged: true, salvaged: false, committed: [], left: [] }
    }
    const saved = salvageUnit(mainRoot, runId, taskId)
    const head = saved.salvaged ? saved.head : tip()
    return {
      task: taskId,
      branch: head === null ? null : branch,
      head,
      merged: false,
      salvaged: saved.salvaged,
      committed: saved.committed,
      left: saved.left,
    }
  })
  const saved = { run: runId, at: now.toISOString(), units }
  const file = path.join(run.runDir(mainRoot, runId), 'saved.json')
  run.writeJson(file, saved)
  return { ...saved, path: file }
}

// The whole run's change on the integration branch, from the first launch's base, so that a relaunch
// does not drop the changes of the launches before it.
function finalPackage(cwd, runId) {
  const { mainRoot } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  const { branch } = graph.integration
  const base = graph.integration.firstBase || graph.integration.base
  const tip = git(['rev-parse', branch], mainRoot).stdout
  return { path: writePackage(mainRoot, runId, 'final', `run ${runId} (${branch})`, base, tip), base, head: tip }
}

// Both sides of a rename are listed, and names are not quoted, whatever characters they hold.
function changedFiles(mainRoot, base, branch) {
  const args = ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '-z', `${base}..${branch}`]
  return nulEntries(git(args, mainRoot, { raw: true }).stdout)
}

// ---- The merge lock ----
// A merge commits on the integration branch before it runs the tests, and resets the branch when they
// fail. For its whole duration it holds <runDir>/merging, {pid, time}. Unit setup takes the same
// lock before using the integration tip, and lane checks read only between merges. A lock whose
// process is gone, or that is older than 30 minutes, is stale.

const MERGE_LOCK_STALE_MS = 30 * 60 * 1000
const MERGE_WAIT_MS = 30 * 60 * 1000
const MERGE_POLL_MS = 200
const MERGE_GUARD_RETRIES = 2
const MERGE_LOCK_BUSY = 'integration merge lock is busy; retry the operation'

function mergeLockFile(mainRoot, runId) {
  return path.join(run.runDir(mainRoot, runId), 'merging')
}


// The lock's {pid, time}, or null when there is none. A lock that cannot be read yet, because its
// holder is still writing it, has no pid and dates from its file.
function readMergeLock(file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  let lock = null
  try {
    lock = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    // Read as a lock without a pid.
  }
  return {
    pid: Number.isInteger(lock?.pid) && lock.pid > 0 ? lock.pid : null,
    time: typeof lock?.time === 'number' ? lock.time : stat.mtimeMs,
  }
}

function isFreshLock(lock) {
  return lock !== null && Date.now() - lock.time < MERGE_LOCK_STALE_MS && (lock.pid === null || processAlive(lock.pid))
}

// A delayed cleanup can remove only its marker. A successor is published with its own
// marker already inside, so rmdir cannot remove the successor's directory.
function removeMergeGuardMarker(dir, marker) {
  try { fs.unlinkSync(path.join(dir, marker)) } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  try { fs.rmdirSync(dir) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
}

// Field 22 after counting from the state field. The command name can contain spaces and parentheses.
function mergeGuardStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const prefix = `${pid} (`
    const close = stat.lastIndexOf(') ')
    if (!stat.startsWith(prefix) || close < prefix.length) return null
    const start = stat.slice(close + 2).trim().split(/\s+/)[19]
    return /^(0|[1-9][0-9]*)$/.test(start) ? start : null
  } catch {
    return null
  }
}

// Without both start times, only ESRCH establishes that the owner is gone.
function mergeGuardOwnerGone(pid, start) {
  if (start !== undefined) {
    const current = mergeGuardStart(pid)
    if (current !== null && current !== start) return true
  }
  try { process.kill(pid, 0) } catch (err) { return err.code === 'ESRCH' }
  return false
}

function recoverMergeGuard(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (err) {
    if (err.code === 'ENOENT') return true
    if (err.code === 'ENOTDIR') return false
    throw err
  }
  if (entries.length === 0) return true
  if (entries.length !== 1 || !entries[0].isFile()) return false
  const marker = entries[0].name
  const owner = /^([1-9][0-9]*)(?:-(0|[1-9][0-9]*))?-[0-9a-f]{32}$/.exec(marker)
  if (!owner || Number(owner[1]) > 0x7fffffff) return false
  if (!mergeGuardOwnerGone(Number(owner[1]), owner[2])) return false
  removeMergeGuardMarker(dir, marker)
  return true
}

// Serialize changes to merging. A live guard protects only the lock file transition.
// Contenders wait outside the guard, and lane readers still use only merging.
function tryWithMergeGuard(file, action) {
  const dir = file + '.guard'
  const start = mergeGuardStart(process.pid)
  const owner = start === null ? String(process.pid) : `${process.pid}-${start}`
  const marker = `${owner}-${randomBytes(16).toString('hex')}`
  const staging = fs.mkdtempSync(dir + '-')
  try {
    fs.writeFileSync(path.join(staging, marker), '')
    for (let attempt = 0; attempt < 2; attempt++) {
      try { fs.renameSync(staging, dir) } catch (err) {
        if (['ENOTDIR', 'EISDIR'].includes(err.code)) return undefined
        if (!['ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
        if (attempt === 0 && recoverMergeGuard(dir)) continue
        return undefined
      }
      try { return action() } finally { removeMergeGuardMarker(dir, marker) }
    }
  } finally {
    removeMergeGuardMarker(staging, marker)
  }
}

function takeMergeLock(file, retries = Infinity) {
  let guardBusy = 0
  for (let attempt = 0; ; attempt++) {
    const lock = tryWithMergeGuard(file, () => {
      const previous = readMergeLock(file)
      if (isFreshLock(previous)) return null
      if (previous !== null) fs.rmSync(file, { force: true })
      const mine = { pid: process.pid, time: Date.now() }
      try { fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx' }) } catch (err) {
        if (err.code === 'EEXIST') return null
        throw err
      }
      return mine
    })
    if (lock) return lock
    guardBusy = lock === undefined ? guardBusy + 1 : 0
    if (attempt >= retries || guardBusy > (retries === Infinity ? 25 : MERGE_GUARD_RETRIES)) throw new Error(MERGE_LOCK_BUSY)
    sleepSync(MERGE_POLL_MS)
  }
}

// Drops the lock while it is still this one: a lock replaced as stale belongs to its new holder.
function dropMergeLock(file, mine) {
  for (let attempt = 0; ; attempt++) {
    const dropped = tryWithMergeGuard(file, () => {
      const lock = readMergeLock(file)
      if (lock && lock.pid === mine.pid && lock.time === mine.time) fs.rmSync(file, { force: true })
      return true
    })
    if (dropped) return
    if (attempt >= MERGE_GUARD_RETRIES) throw new Error(MERGE_LOCK_BUSY)
    sleepSync(MERGE_POLL_MS)
  }
}

// A failed release must leave the operation's outcome intact. Ensure also requires a confirmed
// release before using its snapshot to create or advance a unit.
function withMergeLock(file, action, { retries, requireRelease = false } = {}) {
  const lock = takeMergeLock(file, retries)
  let completed = false
  try {
    const result = action()
    completed = true
    return result
  } finally {
    try {
      dropMergeLock(file, lock)
    } catch (err) {
      if (requireRelease && completed) throw err
      console.warn(`aether-wt: merge lock cleanup pending at ${file} (${err.message})`)
    }
  }
}

// Returns what read() reads while no merge of the run holds the lock. A read that a merge began
// during is read again after it. After 30 minutes of waiting it reads anyway.
function betweenMerges(mainRoot, runId, read) {
  const file = mergeLockFile(mainRoot, runId)
  const deadline = Date.now() + MERGE_WAIT_MS
  for (;;) {
    while (isFreshLock(readMergeLock(file)) && Date.now() < deadline) sleepSync(MERGE_POLL_MS)
    const value = read()
    if (!isFreshLock(readMergeLock(file)) || Date.now() >= deadline) return value
  }
}

// Merges one unit into the integration branch, holding the run's merge lock throughout. Callers
// serialize merges; the lock is for the lane checks that read the branch meanwhile.
function merge(cwd, runId, taskId, options = {}) {
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  const file = mergeLockFile(mainRoot, runId)
  return withMergeLock(file, () => mergeUnit(mainRoot, graph, runId, taskId, options))
}

// The Lead's exit for a marker whose commit is on the integration branch but that merge will not
// rerun (unverified-buried, unverified-moved, or a task --only dropped). It verifies the branch
// as it is and never changes it. A marker is removed only after a passing run at a tip that
// contains its commit (issue #78). The marker file is the list: graph.tasks is not consulted.
function settleUnit(cwd, runId, taskId, options = {}) {
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const graph = loadGraph(mainRoot, runId)
  const file = mergeLockFile(mainRoot, runId)
  return withMergeLock(file, () => settleMarked(mainRoot, graph, runId, taskId, options))
}

// Refusals come before any judgment of the marker. A dirty worktree, a half merge or an index.lock
// can mean a git process is still at work, and the merge lock goes stale when its node process dies.
function settleMarked(mainRoot, graph, runId, taskId, { timeoutMs = 15 * 60 * 1000 } = {}) {
  if (!markerRecord(mainRoot, runId, taskId)) return { settled: false, reason: 'no-marker' }
  const integration = graph.integration.worktree
  if (!isDirectory(integration)) {
    return { settled: false, reason: 'missing-integration', detail: `the integration worktree ${integration} is missing` }
  }
  const current = currentBranch(integration)
  if (current !== graph.integration.branch) {
    return {
      settled: false,
      reason: 'wrong-branch',
      detail: `the integration worktree is on ${current || 'a detached HEAD'}, not ${graph.integration.branch}`,
    }
  }
  if (git(['status', '--porcelain', '--untracked-files=no'], integration).stdout !== '') {
    return { settled: false, reason: 'dirty-integration', detail: 'the integration worktree has uncommitted changes' }
  }
  if (mergeHeadFile(integration)) {
    return { settled: false, reason: 'merge-in-progress', detail: 'the integration worktree has MERGE_HEAD' }
  }
  const indexLock = indexLockFile(integration)
  if (indexLock) {
    return { settled: false, reason: 'index-locked', detail: `index.lock is present at ${indexLock}` }
  }
  const live = classifyMarker(mainRoot, graph, runId, taskId)
  if (!live.live) return { settled: false, reason: 'not-live', detail: live.detail }
  return runSettleTests(mainRoot, graph, runId, taskId, integration, live.commit, timeoutMs)
}

// The path of index.lock in the integration worktree's git directory, or null when it is absent.
// `git rev-parse --git-path` names the file whether or not it exists.
function indexLockFile(integration) {
  const found = git(['rev-parse', '--git-path', 'index.lock'], integration, { allowFail: true })
  if (found.status !== 0 || found.stdout === '') return null
  const file = path.resolve(integration, found.stdout)
  return exists(file) ? file : null
}

// A marker is live when its commit is on the integration branch, when `before` names a merge commit
// that is, or when it names neither (a half-written file: a merge commit may exist that it never
// recorded). Anything else blocks nothing and is not cleared. `commit` in the result is the marked
// commit, or null when the marker named none.
function classifyMarker(mainRoot, graph, runId, taskId) {
  const marker = markerRecord(mainRoot, runId, taskId)
  if (!marker) return { live: false, detail: 'the task has no marker' }
  if (marker.commit) {
    const sha = unverifiedCommit(mainRoot, graph, runId, taskId)
    if (sha) return { live: true, commit: sha }
    return { live: false, detail: 'the marked commit is not on the integration branch' }
  }
  if (!marker.before) return { live: true, commit: null }
  if (unverifiedCommit(mainRoot, graph, runId, taskId)) return { live: true, commit: null }
  return { live: false, detail: 'the marker names no commit on the integration branch' }
}

// The plan's tests at the current tip, with the same timeout, buffer and baseline judgment as
// settleMerge. A pass clears the marker. A failure or a kill keeps it and resets nothing.
function runSettleTests(mainRoot, graph, runId, taskId, integration, commit, timeoutMs) {
  const maxBuffer = 64 * 1024 * 1024
  const tip = head(integration)
  const started = Date.now()
  let tests
  try {
    tests = common.runShell(graph.testCommand, { cwd: integration, timeoutMs, maxBuffer })
  } finally {
    recordTiming(run.runDir(mainRoot, runId), 'merge-tests', Date.now() - started)
  }
  const passed = (extra) => {
    clearUnverifiedMarker(mainRoot, runId, taskId)
    const result = { settled: true, task: taskId, commit, tip }
    if (extra) Object.assign(result, extra)
    return result
  }
  if (tests.status === 0) return passed()
  const output = `${tests.stdout || ''}\n${tests.stderr || ''}`
  const verdict = tests.status === null ? { pass: false } : judge(readBaseline(mainRoot, runId), { exitCode: tests.status, output })
  if (verdict.pass) return passed({ knownFailures: verdict.known })
  return {
    settled: false,
    reason: 'tests',
    exitCode: tests.status,
    timedOut: Boolean(tests.error && tests.error.code === 'ETIMEDOUT'),
    output: `${tests.stdout || ''}${tests.stderr || ''}`.slice(-4000),
  }
}

// The run's test baseline, or null when it is missing or unreadable.
function readBaseline(mainRoot, runId) {
  try {
    const baseline = run.readJson(path.join(run.runDir(mainRoot, runId), 'baseline.json'))
    return baseline && Array.isArray(baseline.signatures) ? baseline : null
  } catch {
    return null
  }
}

// Runs the plan's tests against the merge commit that is already on the integration branch, then
// keeps that commit or resets it. The marker is written before this runs. It is removed when the
// tests have finished and the merge was kept or reset; a process killed during the tests leaves
// it (issue #2). `before` is the integration tip this merge commit was made on, and the commit is
// undone only while it is still the tip. `rerun` marks a call that did not merge again, and the
// commit it returns is the marked one, not whatever the worktree's head is afterwards.
function settleMerge(mainRoot, graph, runId, taskId, integration, before, { timeoutMs, rerun = false, commit = null }) {
  const maxBuffer = 64 * 1024 * 1024
  const started = Date.now()
  let tests
  try {
    tests = common.runShell(graph.testCommand, { cwd: integration, timeoutMs, maxBuffer })
  } finally {
    recordTiming(run.runDir(mainRoot, runId), 'merge-tests', Date.now() - started)
  }
  const kept = (extra) => {
    clearUnverifiedMarker(mainRoot, runId, taskId)
    const result = { merged: true, commit: rerun && commit ? commit : head(integration) }
    if (rerun) result.rerun = true
    if (extra) Object.assign(result, extra)
    return result
  }
  if (tests.status === 0) return kept()
  // A run that was killed (timed out, or its output overflowed the buffer) did not finish, so its
  // output cannot show that only known tests fail. Such a run is undone without the baseline.
  const output = `${tests.stdout || ''}\n${tests.stderr || ''}`
  const verdict = tests.status === null ? { pass: false } : judge(readBaseline(mainRoot, runId), { exitCode: tests.status, output })
  if (verdict.pass) return kept({ knownFailures: verdict.known })
  // Undo only the merge commit this call is settling, and only while it is still the tip.
  const reverted = git(['rev-parse', 'HEAD^1'], integration).stdout === before
  if (reverted) git(['reset', '--hard', before], integration)
  // Tests finished. The marker stays only when the commit could not be reverted, so the unit remains unverified.
  if (reverted) clearUnverifiedMarker(mainRoot, runId, taskId)
  const result = {
    merged: false,
    reason: 'tests',
    exitCode: tests.status,
    timedOut: Boolean(tests.error && tests.error.code === 'ETIMEDOUT'),
    reverted,
    output: `${tests.stdout || ''}${tests.stderr || ''}`.slice(-4000),
  }
  if (verdict.reason === 'new failures') result.newFailures = verdict.new
  return result
}

// The widen list the Lead's delivered fix names for this unit (issue #258), or no paths.
// An unreadable or missing record widens nothing: without a delivery in state `delivered`,
// the merge refuses outside files as before.
function deliveredWiden(mainRoot, runId, taskId) {
  try {
    const record = JSON.parse(fs.readFileSync(run.stuckFile(mainRoot, runId, taskId), 'utf8'))
    if (record && record.state === 'delivered' && Array.isArray(record.delivered && record.delivered.widen)) {
      return record.delivered.widen.filter((p) => typeof p === 'string')
    }
  } catch {
    // No record, or one that cannot be read: nothing is widened.
  }
  return []
}

function mergeUnit(mainRoot, graph, runId, taskId, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const task = graph.tasks[taskId]
  if (!task) throw new Error(`${taskId} is not in run ${runId}`)
  const integration = graph.integration.worktree
  const branch = run.unitBranch(runId, taskId)
  if (!isDirectory(integration)) {
    return { merged: false, reason: 'missing-integration', detail: `the integration worktree ${integration} is missing` }
  }
  const current = currentBranch(integration)
  if (current !== graph.integration.branch) {
    return {
      merged: false,
      reason: 'wrong-branch',
      detail: `the integration worktree is on ${current || 'a detached HEAD'}, not ${graph.integration.branch}`,
    }
  }
  // A kill inside git merge leaves MERGE_HEAD and this unit's marker with no commit. The worktree
  // then looks dirty, and every later merge is refused with nothing that recovers it (issue #2).
  abortUnfinishedMerge(mainRoot, runId, taskId, integration)
  if (git(['status', '--porcelain', '--untracked-files=no'], integration).stdout !== '') {
    return { merged: false, reason: 'dirty-integration', detail: 'the integration worktree has uncommitted changes' }
  }
  // A merge never starts on top of a commit whose tests did not finish (issue #2). The marker
  // files are the list, not the graph: a relaunch with --only, or a unit the Lead adopted, drops
  // tasks from the graph and would hide a live marker. Another unit's marker is refused at once,
  // with no test run and no attempt to settle that unit. This unit's marker is rerun only while
  // its commit is still the tip and its branch is already merged; anything newer is left as it is.
  const pending = []
  for (const id of markerTaskIds(mainRoot, runId)) {
    const marker = markerRecord(mainRoot, runId, id)
    if (!marker) continue
    if (!marker.commit && !marker.before) {
      pending.push({ task: id, commit: null })
      continue
    }
    const commit = unverifiedCommit(mainRoot, graph, runId, id)
    if (commit) pending.push({ task: id, commit })
  }
  const other = pending.find((item) => item.task !== taskId)
  if (other) return { merged: false, reason: 'unverified-other', task: other.task, commit: other.commit }
  const mine = pending.find((item) => item.task === taskId)
  if (mine) {
    const tip = git(['rev-parse', graph.integration.branch], mainRoot).stdout
    if (!mine.commit || mine.commit !== tip) return { merged: false, reason: 'unverified-buried', commit: mine.commit }
    // A relaunch can commit more on the branch that was kept. The marked commit is still the tip,
    // but those commits are not in it: rerunning the tests would pass the old tree and report the
    // unit merged, and close would then keep the new commits only as a patch (issue #2). A branch
    // that is already merged, or already gone, has nothing newer, so the rerun is the one it was.
    if (branchExists(mainRoot, branch) && !isMerged(mainRoot, graph, branch)) {
      return { merged: false, reason: 'unverified-moved', commit: mine.commit }
    }
    const before = git(['rev-parse', `${mine.commit}^1`], integration).stdout
    return settleMerge(mainRoot, graph, runId, taskId, integration, before, { timeoutMs, rerun: true, commit: mine.commit })
  }
  // A merge of a unit that is already in is the merge it already has (issue 002): a relaunch of a
  // unit whose merge output was lost must not try to merge its work a second time. unitStatus
  // tells an empty branch (nothing of its own since the run's base) from a merged one.
  if (branchExists(mainRoot, branch)) {
    const status = unitStatus(mainRoot, runId, taskId)
    if (status.merged) return { merged: true, commit: status.commit, already: true }
  }
  const base = unitBase(mainRoot, graph, branch)
  const files = changedFiles(mainRoot, base, branch)
  if (files.length === 0) {
    const result = { merged: false, reason: 'empty', detail: `${branch} has no changes to merge` }
    // Work that was never committed is not merged; say where it is.
    const worktree = run.unitWorktree(mainRoot, runId, taskId)
    const uncommitted = isWorktreeRoot(worktree) ? uncommittedFiles(worktree) : []
    if (uncommitted.length > 0) result.uncommitted = uncommitted
    return result
  }
  // Paths the Lead's delivered fix widens outside the unit's Owns (issue #258): the merge
  // takes exactly those, nothing else. Only a record still waiting for its merge counts: once
  // the wait ends, or without a delivery, the widening dies with it and nothing is removed.
  const outside = files.filter((f) => !ownsCover(f, task.owns, task.generated) && !deliveredWiden(mainRoot, runId, taskId).includes(f))
  if (outside.length) return { merged: false, reason: 'ownership', files: outside }

  const before = head(integration)
  // Before the merge, with no commit yet: a kill between the merge and the fill still leaves it.
  // `before` is this tip, so the fallback cannot take an older merge of the same unit. A merge
  // that fails before the tests start clears it, so a conflict leaves no marker.
  writeUnverifiedMarker(mainRoot, runId, taskId, null, before)
  let attempt
  try {
    attempt = git(['merge', '--no-ff', '--no-edit', '-m', `Merge ${branch}`, branch], integration, { allowFail: true })
  } catch (err) {
    clearUnverifiedMarker(mainRoot, runId, taskId)
    throw err
  }
  if (attempt.status !== 0) {
    const unmerged = nulEntries(
      git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U', '-z'], integration, {
        allowFail: true,
        raw: true,
      }).stdout,
    )
    git(['merge', '--abort'], integration, { allowFail: true })
    clearUnverifiedMarker(mainRoot, runId, taskId)
    // Without unmerged files, git refused before merging, as for an untracked file in the way.
    const reason = unmerged.length > 0 ? 'conflict' : 'merge-failed'
    return { merged: false, reason, files: unmerged, detail: attempt.stderr || attempt.stdout }
  }

  const mergedCommit = head(integration)
  writeUnverifiedMarker(mainRoot, runId, taskId, mergedCommit, before)
  return settleMerge(mainRoot, graph, runId, taskId, integration, before, { timeoutMs, commit: mergedCommit })
}

// Drops one registry entry, and the directory with it when it is there. Works for a missing directory.
function unregisterWorktree(mainRoot, worktree) {
  return git(['worktree', 'remove', '--force', worktree], mainRoot, { allowFail: true }).status === 0
}

// Removes one worktree under `root`: git drops its registry entry and its directory, then whatever
// is left on disk is deleted by hand. Returns true when neither the entry nor the directory remains.
function removeWorktreePath(mainRoot, worktree, registered, root = unitsDir(mainRoot)) {
  assertInside(worktree, root)
  let unregistered = !registered || unregisterWorktree(mainRoot, worktree)
  if (exists(worktree)) fs.rmSync(worktree, { recursive: true, force: true })
  // Git refuses a worktree whose directory is broken, but not one whose directory is gone.
  if (!unregistered) unregistered = unregisterWorktree(mainRoot, worktree)
  return unregistered && !exists(worktree)
}

// MERGE_HEAD of the integration worktree, or null when this worktree is not mid-merge.
function mergeHeadFile(integration) {
  const found = git(['rev-parse', '--git-path', 'MERGE_HEAD'], integration, { allowFail: true })
  if (found.status !== 0 || found.stdout === '') return null
  const file = path.resolve(integration, found.stdout)
  return exists(file) ? file : null
}

// A kill inside git merge leaves MERGE_HEAD and this unit's marker with no commit. Abort that
// merge and clear the marker, so the worktree is usable again. A kill in the post-merge hook is
// later: the merge commit is already HEAD, and MERGE_HEAD stays until the hook returns. Abort
// then only drops that leftover state. The marker stays, so the commit is still unverified and a
// rerun can settle it; clearing it would report the unit as having nothing to merge. If the abort
// does move that commit, it is put back: a reset may not undo it (issue #2). A marker that already
// names its commit, or another unit's merge, is left alone.
function abortUnfinishedMerge(mainRoot, runId, taskId, integration) {
  const marker = markerRecord(mainRoot, runId, taskId)
  if (!marker || marker.commit) return
  if (!mergeHeadFile(integration)) return
  const branch = run.unitBranch(runId, taskId)
  if (!branchExists(mainRoot, branch)) return
  const unitTip = git(['rev-parse', branch], mainRoot).stdout
  const mergeHead = git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], integration, { allowFail: true })
  if (mergeHead.status !== 0 || !mergeHead.stdout) return
  const mHead = mergeHead.stdout
  const isOwn = mHead === unitTip || git(['merge-base', '--is-ancestor', mHead, unitTip], mainRoot, { allowFail: true }).status === 0
  if (!isOwn) return

  const tip = head(integration)
  const committed = git(['merge-base', '--is-ancestor', mHead, 'HEAD'], integration, { allowFail: true }).status === 0
  const aborted = git(['merge', '--abort'], integration, { allowFail: true })
  if (aborted.status !== 0) return
  if (committed) {
    if (head(integration) !== tip) git(['reset', '--hard', tip], integration)
    return
  }
  clearUnverifiedMarker(mainRoot, runId, taskId)
}

// True when everything on `branch` is already in the integration branch.
function isMerged(mainRoot, graph, branch) {
  const r = git(['merge-base', '--is-ancestor', branch, graph.integration.branch], mainRoot, { allowFail: true })
  return r.status === 0
}

// Branches under aether/ (or aether/<run>/) with the commit each one points to.
function aetherBranches(mainRoot, runId = null) {
  const pattern = runId ? `refs/heads/aether/${runId}` : 'refs/heads/aether'
  const out = git(['for-each-ref', '--format=%(objectname) %(refname)', pattern], mainRoot).stdout
  if (out === '') return []
  return out
    .split('\n')
    .map((line) => {
      const space = line.indexOf(' ')
      return { branch: line.slice(space + 1).replace(/^refs\/heads\//, ''), tip: line.slice(0, space) }
    })
    .filter(({ branch }) => branch.startsWith('aether/'))
}

// Where a patch of this unit starts. After a merge, unitBase is the branch tip, so the diff of an
// unverified unit would be empty and its work would be gone once that commit is reset. The parent
// of the marked merge commit is the integration line the branch was merged onto.
function patchBase(mainRoot, graph, runId, taskId, branch) {
  const marked = unverifiedCommit(mainRoot, graph, runId, taskId)
  if (!marked) return unitBase(mainRoot, graph, branch)
  const parent = git(['rev-parse', '--verify', '--quiet', `${marked}^1`], mainRoot, { allowFail: true })
  if (parent.status !== 0) return unitBase(mainRoot, graph, branch)
  const base = git(['merge-base', parent.stdout, branch], mainRoot, { allowFail: true })
  if (base.status !== 0 || base.stdout === '') return unitBase(mainRoot, graph, branch)
  return base.stdout
}

// Saves the unit's work that is not in the integration branch as a patch for `git apply`.
// When the worktree is there, the patch also covers its uncommitted and untracked files.
function writePatch(mainRoot, graph, runId, taskId, worktree) {
  const file = path.join(run.runDir(mainRoot, runId), 'patches', `${taskId}.patch`)
  // Once the worktree is gone, its patch may be the only copy of uncommitted work.
  // A branch-only diff cannot reconstruct it, so repeated sweeps must keep it intact.
  if (!worktree && exists(file)) return file
  const branch = run.unitBranch(runId, taskId)
  const base = patchBase(mainRoot, graph, runId, taskId, branch)
  let diff
  if (worktree) {
    git(['add', '-A'], worktree)
    diff = git(['diff', '--binary', '--cached', base], worktree, { raw: true })
  } else {
    diff = git(['diff', '--binary', `${base}..${branch}`], mainRoot, { raw: true })
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, diff.bytes)
  return file
}

// Removes a unit's worktree and, unless its merge is still unverified, its branch. What the task owns
// among the worktree's uncommitted files is committed on the branch first, as salvageUnit does. The
// unit's work is then saved as a patch when the caller asks for it, when the branch is not merged
// into the integration branch, when that merge is still unverified, or when the worktree holds
// uncommitted or untracked files.
function removeUnit(cwd, runId, taskId, { keepPatch = false } = {}) {
  run.assertRunId(runId)
  run.assertTaskId(taskId)
  const { mainRoot } = repoPaths(cwd)
  const worktree = run.unitWorktree(mainRoot, runId, taskId)
  const branch = run.unitBranch(runId, taskId)
  const hasBranch = branchExists(mainRoot, branch)
  const inWorktree = isWorktreeRoot(worktree)
  let patch = null
  // An unverified merge is on the integration branch, so the unit tip looks merged. Removing it
  // would drop the only copy of the work once that commit is reset by hand (issue #2).
  let keepBranch = false
  if (hasBranch) {
    const graph = loadGraph(mainRoot, runId)
    if (inWorktree && graph.tasks[taskId]) commitOwnedWork(worktree, graph.tasks[taskId], taskId)
    keepBranch = unverifiedCommit(mainRoot, graph, runId, taskId) !== null
    if (keepPatch || keepBranch || !isMerged(mainRoot, graph, branch) || (inWorktree && uncommittedFiles(worktree).length > 0)) {
      patch = writePatch(mainRoot, graph, runId, taskId, inWorktree ? worktree : null)
    }
  }
  removeWorktreePath(mainRoot, worktree, registeredWorktrees(mainRoot).includes(worktree))
  if (hasBranch && !keepBranch) git(['branch', '-D', branch], mainRoot)
  return { removed: true, patch }
}

// The worktrees of a run: those in git's registry, plus any directory left in the run's folder.
function runWorktrees(mainRoot, runId) {
  const dir = run.worktreesDir(mainRoot, runId)
  const registered = new Set(aetherWorktrees(mainRoot, runId))
  const paths = new Set(registered)
  if (isDirectory(dir)) for (const name of fs.readdirSync(dir)) paths.add(path.join(dir, name))
  return { paths: [...paths].sort(), registered }
}

// True when a quota pause recorded in <mainRoot>/.aether/autonomy/<id>/run.json names this swarm run
// among its saved units. A record that cannot be read, or is not JSON, names nothing.
function pausedByQuota(mainRoot, runId) {
  const dir = path.join(run.aetherDir(mainRoot), 'autonomy')
  const names = orEmpty(() => fs.readdirSync(dir), [])
  return names.some((name) =>
    orEmpty(() => {
      const { quotaPauses } = run.readJson(path.join(dir, name, 'run.json'))
      if (!Array.isArray(quotaPauses)) return false
      return quotaPauses.some((pause) => Array.isArray(pause?.savedUnits) && pause.savedUnits.some((unit) => unit?.swarmRun === runId))
    }, false),
  )
}

// A run was interrupted when `save` wrote its saved.json, or when a quota pause names it. The sweep
// of an interrupted run keeps its unmerged branches, so that a relaunch starts from them.
function wasInterrupted(mainRoot, runId) {
  return exists(path.join(run.runDir(mainRoot, runId), 'saved.json')) || pausedByQuota(mainRoot, runId)
}

// Saves, as removeUnit does, the work of each unit of a run that is not merged or not committed.
// In an interrupted run, a unit that unitStatus (or mergedUnits) does not count as merged first
// commits on its branch what its Owns covers, and its branch is kept: it is in `saved`, with its tip.
// Returns the patch files, the saved branches, the units whose work could not be saved (their
// base is unknown, or their commit failed), whose worktree and branch stay, and `retained`: the
// tasks whose branch is not integrated in the integration branch, or that cannot be judged because
// the graph cannot be read. The patch of each retained task is still written.
function savePatches(mainRoot, runId, interrupted) {
  const patches = []
  const kept = new Set()
  const saved = []
  const graphFile = path.join(run.runDir(mainRoot, runId), 'graph.json')
  let graph = null
  let graphUnreadable = false
  if (exists(graphFile)) {
    try {
      graph = run.readJson(graphFile)
    } catch {
      graphUnreadable = true
    }
  }
  const branches = aetherBranches(mainRoot, runId)
  const taskOf = (branch) => branch.split('/')[2]
  // Without a trustworthy graph neither a base nor mergedness can be judged.
  if (!graph || graphUnreadable || !graph.integration || !graph.integration.branch || !graph.tasks) {
    // With no trustworthy base a patch cannot be produced. Keep every worktree,
    // including directories without a branch, rather than discarding unsaved files.
    for (const worktree of runWorktrees(mainRoot, runId).paths) kept.add(path.basename(worktree))
    const retained = branches.map(({ branch }) => taskOf(branch)).sort()
    return { patches, kept, saved, retained }
  }

  const unitWorktree = (taskId) => {
    const worktree = run.unitWorktree(mainRoot, runId, taskId)
    return isWorktreeRoot(worktree) ? worktree : null
  }
  // A recreated worktree does not contain the unsaved work in an earlier patch. Keep both
  // copies rather than overwriting the patch or discarding newer work in the worktree.
  for (const { branch } of branches) {
    const taskId = taskOf(branch)
    if (unitWorktree(taskId) && exists(path.join(run.runDir(mainRoot, runId), 'patches', `${taskId}.patch`))) kept.add(taskId)
  }
  if (interrupted) {
    // The work is committed before mergedness is judged: a branch cut after another unit's merge, with
    // only uncommitted work of its own, would otherwise count as merged and be deleted.
    for (const { branch } of branches) {
      const taskId = branch.split('/')[2]
      const worktree = unitWorktree(taskId)
      if (!worktree || kept.has(taskId)) continue
      try {
        if (graph && graph.tasks[taskId]) commitOwnedWork(worktree, graph.tasks[taskId], taskId)
        // Without the graph there is no Owns to commit and no base for a patch: uncommitted work stays.
        else if (uncommittedFiles(worktree).length > 0) kept.add(taskId)
      } catch {
        kept.add(taskId)
      }
    }
  }
  const merged = graph && interrupted ? new Set(orEmpty(() => mergedUnits(mainRoot, runId), [])) : new Set()
  for (const { branch } of branches) {
    const taskId = branch.split('/')[2]
    const worktree = unitWorktree(taskId)
    const inWorktree = worktree !== null
    if (kept.has(taskId)) continue
    if (interrupted && !merged.has(taskId)) {
      try {
        if (graph && !kept.has(taskId)) patches.push(writePatch(mainRoot, graph, runId, taskId, worktree))
      } catch {
        kept.add(taskId)
      }
      saved.push({ task: taskId, branch, head: git(['rev-parse', branch], mainRoot).stdout })
      continue
    }
    if (!graph) continue
    // The same as removeUnit: a marker whose commit is on the integration branch is not merged,
    // so the sweep writes the patch and keeps the branch (issue #2).
    const marked = unverifiedCommit(mainRoot, graph, runId, taskId) !== null
    try {
      if (marked || !isMerged(mainRoot, graph, branch) || (inWorktree && uncommittedFiles(worktree).length > 0)) {
        patches.push(writePatch(mainRoot, graph, runId, taskId, inWorktree ? worktree : null))
      }
    } catch {
      kept.add(taskId)
    }
    if (marked && !kept.has(taskId)) saved.push({ task: taskId, branch, head: git(['rev-parse', branch], mainRoot).stdout })
  }
  // Retain every branch whose current tip is not integrated, including adopted units.
  const retained = []
  for (const { branch } of branches) {
    const taskId = taskOf(branch)
    let unmerged = false
    try {
      if (unverifiedCommit(mainRoot, graph, runId, taskId) !== null) unmerged = true
      else if (!isMerged(mainRoot, graph, branch)) unmerged = true
    } catch {
      unmerged = true
    }
    if (unmerged) retained.push(taskId)
  }
  retained.sort()
  return { patches, kept, saved, retained }
}

// Stops the processes of a run's lane calls: the lane's own and the agy it started, by their pid
// files, when they carry the call's marker; then every process marked as any call of the run, since
// agy starts its commands in sessions of their own. Returns the calls where something was stopped.
function stopLaneProcesses(mainRoot, runId) {
  const lanesDir = path.join(run.runDir(mainRoot, runId), 'lanes')
  const stopped = new Set()
  if (isDirectory(lanesDir)) {
    for (const call of fs.readdirSync(lanesDir).sort()) {
      const dir = path.join(lanesDir, call)
      if (!isDirectory(dir)) continue
      const marker = `${runId}/${call}`
      const results = ['pid', 'agy.pid'].map((name) => killGroup(path.join(dir, name), marker))
      if (results.some((result) => result.killed)) stopped.add(call)
    }
  }
  for (const marker of killMarked(`${runId}/`, { prefix: true })) stopped.add(marker.slice(runId.length + 1))
  return [...stopped].sort()
}

// The lane copies of a run: those in git's registry, plus any directory left in the run's folder.
function laneCopyNames(mainRoot, runId, root) {
  const dir = path.join(root, runId)
  const names = new Set()
  for (const worktree of registeredWorktrees(mainRoot)) {
    if (isInside(worktree, dir)) names.add(path.relative(dir, worktree).split(path.sep)[0])
  }
  if (isDirectory(dir)) for (const name of fs.readdirSync(dir)) names.add(name)
  return [...names].sort()
}

// Removes a run's lane copies and their folder. Only the copies' own registry entries are dropped,
// by path: git's registry is not pruned as a whole, so another worktree that happens to be
// unreachable keeps its entry.
function removeLaneCopies(mainRoot, runId) {
  const roots = [laneCopiesRoot(mainRoot), path.join(run.aetherDir(mainRoot), 'lanes')]
  const registered = new Set(registeredWorktrees(mainRoot))
  const removed = new Set()
  for (const root of roots) {
    const dir = path.join(root, runId)
    for (const name of laneCopyNames(mainRoot, runId, root)) {
      const copy = path.join(dir, name)
      if (removeWorktreePath(mainRoot, copy, registered.has(copy), root)) removed.add(name)
    }
    if (exists(dir)) {
      assertInside(dir, root)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  const remaining = new Set(roots.flatMap((root) => laneCopyNames(mainRoot, runId, root)))
  return { removed: [...removed].sort(), remaining: [...remaining].sort() }
}

// The files of a run's patches/ that still hold work no integration branch has: those of tasks that are not merged or
// adopted. A patch of a unit that merged later, or that the Lead adopted, is already in the branch and must not keep
// the run directory for good (the sweep at every session start would visit it again). A run whose graph cannot be
// read keeps every patch.
function pendingPatches(mainRoot, runId, patchesDir) {
  if (!isDirectory(patchesDir)) return []
  const integrated = new Set(orEmpty(() => mergedUnits(mainRoot, runId), []))
  return fs.readdirSync(patchesDir).filter((name) => !integrated.has(name.replace(/\.patch$/, '')))
}

// Removes a run's unit worktrees and branches, after saving their unsaved work as patches. A unit
// whose work cannot be saved is kept, and so is the run directory then. In an interrupted run
// (wasInterrupted), each unmerged unit's work is committed on its branch and the branch is kept, in
// `savedBranches`; the run directory stays then too. A branch of a task in `retained` (not
// integrated, R6) is never deleted. With `finish`, the run directory goes only when nothing is
// kept: no retained task, no saved branch, no live unverified marker, no patch of a task not integrated, and no
// worktree or branch remaining; `finished` says it went. The run's lane processes are stopped and
// its lane copies removed first, so nothing is still writing when the units are saved. With
// `endMark`, the run's end mark is written when its directory is still there afterwards.
function sweepRun(cwd, runId, { finish = false, endMark = false } = {}) {
  run.assertRunId(runId)
  const { mainRoot } = repoPaths(cwd)
  const runDir = run.runDir(mainRoot, runId)
  try {
    return sweepRunBody(mainRoot, runId, { finish })
  } finally {
    // A failing cleanup still leaves the mark when the run directory is still there. A sweep that
    // finished the run deleted that directory, and writing here would recreate it.
    if (endMark && exists(runDir)) {
      run.writeJson(run.launchEndFile(mainRoot, runId), { run: runId, at: new Date().toISOString() })
    }
  }
}

function sweepRunBody(mainRoot, runId, { finish = false } = {}) {
  const stopped = stopLaneProcesses(mainRoot, runId)
  const copies = removeLaneCopies(mainRoot, runId)
  const dir = run.worktreesDir(mainRoot, runId)
  const { patches, kept, saved, retained = [] } = savePatches(mainRoot, runId, wasInterrupted(mainRoot, runId))
  const savedTasks = new Set(saved.map(({ task }) => task))
  const retainedTasks = new Set(retained)
  const removedWorktrees = []
  const { paths, registered } = runWorktrees(mainRoot, runId)
  for (const worktree of paths) {
    if (kept.has(path.basename(worktree))) continue
    if (removeWorktreePath(mainRoot, worktree, registered.has(worktree))) removedWorktrees.push(worktree)
  }
  if (exists(dir) && kept.size === 0) {
    assertInside(dir, unitsDir(mainRoot))
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const removedBranches = []
  const sweepBranches = aetherBranches(mainRoot, runId).map(({ branch }) => branch)
  for (const branch of sweepBranches) {
    const taskId = branch.split('/')[2]
    if (kept.has(taskId) || savedTasks.has(taskId) || retainedTasks.has(taskId)) continue
    git(['branch', '-D', branch], mainRoot)
    removedBranches.push(branch)
  }
  const runDir = run.runDir(mainRoot, runId)
  let finished = false
  // A live marker is the only record that its commit is untested. finalize reaches this with
  // finish set; deleting the directory would make that commit count as merged (issue #2).
  const live = liveUnverified(mainRoot, runId)
  const retainedBranches = sweepBranches.filter((branch) => retainedTasks.has(branch.split('/')[2])).sort()
  const remainingWorktrees = runWorktrees(mainRoot, runId).paths.map((worktree) => path.basename(worktree))
  const remainingBranches = aetherBranches(mainRoot, runId).map(({ branch }) => branch)
  const patchesDir = path.join(runDir, 'patches')
  const hasPatches = pendingPatches(mainRoot, runId, patchesDir).length > 0
  const keepRunDir =
    kept.size > 0 || saved.length > 0 || live.length > 0 || retained.length > 0 || hasPatches || remainingWorktrees.length > 0 || remainingBranches.length > 0
  if (finish && !keepRunDir && exists(runDir)) {
    assertInside(runDir, path.join(run.aetherDir(mainRoot), 'runs'))
    fs.rmSync(runDir, { recursive: true, force: true })
    finished = true
  }
  const result = {
    removedWorktrees,
    removedBranches,
    patches,
    remaining: {
      worktrees: remainingWorktrees,
      branches: remainingBranches,
    },
    lanes: { stopped, removed: copies.removed, remaining: copies.remaining },
    savedBranches: saved,
    retainedBranches,
    finished,
  }
  if (!finished && live.length > 0) result.unverified = true
  return result
}

// True when `dir`, or anything inside it, was modified at or after `cutoff` (ms since the epoch).
// Symlinks are not followed, and the walk stops at the first recent entry.
function modifiedSince(dir, cutoff) {
  return walkNoFollow(dir, (_current, stat) => stat.mtimeMs >= cutoff)
}

// The status of the last record of `runId` in runs.jsonl, or null. Lines that are not JSON are skipped.
function lastRecordStatus(runId, dir = null) {
  let status = null
  for (const base of run.sharedReadDirs(process.env, dir || null).slice().reverse()) {
    const text = orEmpty(() => fs.readFileSync(path.join(base, 'runs.jsonl'), 'utf8'), '')
    for (const line of text.split('\n')) {
      const record = orEmpty(() => JSON.parse(line), null)
      if (record && record.runId === runId) status = record.status
    }
  }
  return status
}

function hasRecordStatus(runId, status, dir = null) {
  return run.sharedReadDirs(process.env, dir || null).some((base) => {
    const text = orEmpty(() => fs.readFileSync(path.join(base, 'runs.jsonl'), 'utf8'), '')
    return text.split('\n').some((line) => {
      const record = orEmpty(() => JSON.parse(line), null)
      return record && record.runId === runId && record.status === status
    })
  })
}

// The session that launched a swarm run, from its state.json (compile writes it), or null.
function runSessionOf(mainRoot, runId) {
  const state = orEmpty(() => run.readJson(path.join(run.runDir(mainRoot, runId), 'state.json')), null)
  return state && typeof state.session === 'string' && state.session !== '' ? state.session : null
}

// True when the session's usage meter wrote a file at or after `cutoff`: the run made calls in the window.
function callsWithin(dataDir, session, cutoff) {
  if (!session || !/^[A-Za-z0-9-]+$/.test(session)) return false
  return modifiedSince(path.join(dataDir, 'usage', session), cutoff)
}

// True when the session is the active one: its marker was active at or after `cutoff`, or its claude process is alive.
function sessionActive(dataDir, session, cutoff) {
  if (!session) return false
  const mark = readMark(dataDir, session)
  if (!mark) return false
  const lastActivity = typeof mark.lastActivity === 'number' ? mark.lastActivity : Number(mark.startedAt) || 0
  return lastActivity >= cutoff || processState(mark.claude ?? null) === 'alive'
}

// Removes runs that were never finalized and have had no activity for `hours`, plus leftovers
// whose run directory is already gone (only the unit worktrees and the branches whose work is integrated: a branch with
// work that is not integrated, or a patch of a task not integrated, is kept). Activity is any change in the run directory or in the
// run's unit worktrees. Each removal is recorded, with the tip of every branch it deletes taken
// before the deletion. A run whose sweep keeps saved branches (an interrupted run) is not removed:
// it is recorded once as interrupted-saved, and its run directory stays for the relaunch.
// A run whose sweep keeps retained branches, patches, worktrees, branches or a live marker (R7)
// keeps its run directory too, is not counted in `swept`, and is recorded as abandoned only once.
// A second call within SWEEP_STALE_INTERVAL_MS of the last sweep does nothing.
function sweepStale(cwd, { hours = 24, now = Date.now(), dataDir = null } = {}) {
  const resolvedDataDir = dataDir ?? run.dataDir()
  const recordDir = dataDir ?? run.sharedDir()
  const { mainRoot } = repoPaths(cwd)
  if (!stampDue(resolvedDataDir, mainRoot, 'stale', now)) return { swept: [] }
  const ids = new Set()
  for (const sub of ['runs', 'worktrees', 'lanes']) {
    const dir = path.join(run.aetherDir(mainRoot), sub)
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) if (run.isRunId(name)) ids.add(name)
    }
  }
  const copiesRoot = laneCopiesRoot(mainRoot)
  if (isDirectory(copiesRoot)) {
    for (const name of fs.readdirSync(copiesRoot)) if (run.isRunId(name)) ids.add(name)
  }
  for (const worktree of registeredWorktrees(mainRoot)) {
    for (const root of [copiesRoot, path.join(run.aetherDir(mainRoot), 'lanes')]) {
      if (!isInside(worktree, root)) continue
      const id = path.relative(root, worktree).split(path.sep)[0]
      if (run.isRunId(id)) ids.add(id)
    }
  }
  for (const worktree of aetherWorktrees(mainRoot)) {
    const id = path.relative(unitsDir(mainRoot), worktree).split(path.sep)[0]
    if (run.isRunId(id)) ids.add(id)
  }
  for (const { branch } of aetherBranches(mainRoot)) {
    const id = branch.split('/')[1]
    if (run.isRunId(id)) ids.add(id)
  }
  const cutoff = now - hours * 3600 * 1000
  const swept = []
  for (const id of [...ids].sort()) {
    const dir = run.runDir(mainRoot, id)
    const worktreesDir = run.worktreesDir(mainRoot, id)
    const session = runSessionOf(mainRoot, id)
    const active = fs.existsSync(dir) && (
      modifiedSince(dir, cutoff) || modifiedSince(worktreesDir, cutoff) ||
      callsWithin(resolvedDataDir, session, cutoff) || sessionActive(resolvedDataDir, session, cutoff)
    )
    if (active) continue
    const sweptAt = new Date(now).toISOString()
    const branches = aetherBranches(mainRoot, id)
    // A live marker keeps the run directory; the sweep does not remove marker files.
    const live = liveUnverified(mainRoot, id)
    const interrupted = wasInterrupted(mainRoot, id)
    // A delegate run is told by the shape of its graph.json; one with no graph or an unreadable one is neither,
    // and is not recorded as abandoned either.
    const graph = orEmpty(() => run.readJson(path.join(dir, 'graph.json')), null)
    const swarm = graph !== null && !run.isDelegateRunGraph(graph)
    const lastStatus = lastRecordStatus(id, dataDir)
    const sweep = sweepRun(cwd, id)
    const removed = new Set(sweep.removedBranches)
    const abandoned = {
      runId: id,
      status: 'abandoned',
      sweptAt,
      repo: mainRoot,
      removedWorktrees: sweep.removedWorktrees.length,
      removedBranches: sweep.removedBranches.length,
      branches: branches.filter(({ branch }) => removed.has(branch)),
    }
    const alreadyAbandoned = hasRecordStatus(id, 'abandoned', dataDir)
    if (swarm && !interrupted && !alreadyAbandoned && lastStatus !== 'finalized') run.appendRecord(abandoned, recordDir)
    const { savedBranches } = sweep
    if (savedBranches.length > 0) {
      // Its branches wait for the relaunch: the run is recorded once, and its directory stays.
      if (!hasRecordStatus(id, 'interrupted-saved', dataDir)) run.appendRecord({ runId: id, status: 'interrupted-saved', sweptAt, repo: mainRoot }, recordDir)
      continue
    }
    if (live.length > 0) continue
    // Unmerged work kept as patches and retained branches, or any worktree or branch remaining,
    // keeps the run directory with its graph and patches (R7): not swept, abandoned recorded once.
    const patchesDir = path.join(dir, 'patches')
    const hasPatches = pendingPatches(mainRoot, id, patchesDir).length > 0
    if ((sweep.retainedBranches && sweep.retainedBranches.length > 0) || hasPatches) continue
    if (sweep.remaining.worktrees.length > 0 || sweep.remaining.branches.length > 0) continue
    // An interrupted or paused run is recorded once as paused, never as abandoned.
    if (interrupted && lastStatus !== 'finalized' && !alreadyAbandoned && !hasRecordStatus(id, 'paused', dataDir)) {
      run.appendRecord({ runId: id, status: 'paused', sweptAt, repo: mainRoot }, recordDir)
    }
    assertInside(dir, path.join(run.aetherDir(mainRoot), 'runs'))
    fs.rmSync(dir, { recursive: true, force: true })
    swept.push(id)
  }
  writeStamp(resolvedDataDir, mainRoot, 'stale', now)
  return { swept }
}

module.exports = {
  COMMIT_SHAPE,
  ensure,
  lessonManifestPath,
  diffPackage,
  salvageUnit,
  adoptUnit,
  finalPackage,
  unitStatus,
  mergedUnits,
  saveRun,
  merge,
  settleUnit,
  betweenMerges,
  removeUnit,
  sweepRun,
  sweepStale,
  lastRecordStatus,
  hasRecordStatus,
  SWEEP_STALE_INTERVAL_MS,
  loadGraph,
  loadRunGraph,
  uncommittedFiles,
  changedFiles,
  unitBase,
  isWorktreeRoot,
  writeUnverifiedMarker,
  abortUnfinishedMerge,
  readBaseline,
  savePatches,
}
