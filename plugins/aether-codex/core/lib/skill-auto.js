'use strict'

// Autonomous skill search, outside any workflow (spec 060, R1, R5, R6, R9, R10, R11, R13): the search runs in the
// background at session start, at each design and at each delegate task that edits. The topics come from the rule
// (skill-topics.js), never from a model; each topic keeps only its best candidate; a candidate is installed only when
// the code stage and `aether:skill-reviewer` both approve it, and only in the project's own `.agents/skills/`.
// The owner's `skill-install` entries of `.aether/pending.jsonl` drain through the same review.
// Family: skill.

const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { repoPaths } = require('./git.js')
const runLib = require('./run.js')
const { readPending, removePending } = require('./pending.js')
const { deriveTopics } = require('./skill-topics.js')
const design = require('./skill-design.js')
const installLib = require('./skill-install.js')
const skillRules = require('./skill-rules.js')
const { isHashRejected, noticeShownRuns, readAutoRuns, recordAutoRun, recordInstall, recordNoticeShown, recordRejection, recordUnfoundTopic, unfoundTopics } = require('./skill-registry.js')

const TRIGGERS = ['startup', 'delegate']
const MAX_TOPICS = 3
const REVIEW_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TEXT_CHARS = 2000
const SOURCE_PATTERN = /^[A-Za-z0-9._~:/-]+$/
const FEATURE_PATTERN = /^specs\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const USAGE = 'usage: aether-plan skills topics [<feature>] [--document <path>] [--payload <path>] [--intent <text>] | aether-plan skills auto [--trigger <startup|delegate>] [--text <text>] | aether-plan skills drain'

function projectPaths(cwd) {
  const start = cwd || process.cwd()
  try {
    const paths = repoPaths(start)
    return { worktree: paths.worktree, mainRoot: paths.mainRoot }
  } catch {
    const root = path.resolve(start)
    return { worktree: root, mainRoot: root }
  }
}

function errorText(err) {
  return String((err && err.message) || err)
}

// Spec 060, eighth review, finding 8: the search and the drain run only inside a project, a git repository whose root is
// not a personal area (the home folder, ~/.agents, ~/.claude). Answers the reason the cwd is not a project, or null.
function notAProjectReason(cwd, home) {
  let paths
  try {
    paths = repoPaths(cwd || process.cwd())
  } catch {
    return 'not a project: no git repository'
  }
  if (installLib.isPersonalArea(paths.worktree, home) || installLib.isPersonalArea(paths.mainRoot, home)) {
    return 'not a project: the root is the home folder or a personal skills folder'
  }
  return null
}

// The command that removes an installed skill: its folder and the project link that copyReviewed creates. Removing the
// folder alone leaves a dangling link, which blocks a later install of the same skill (finding 15).
const uninstallCommand = (name) => `rm -rf .agents/skills/${name} .claude/skills/${name}`

// Collapses every run of whitespace, newlines included, into one space: a reason or a path cannot break the
// session-start notice into a second line.
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()

// The review of one downloaded skill by `aether:skill-reviewer`, run as a separate process that reads every file of
// the skill with Read. Fails closed: a process that fails, times out, is missing or gives no explicit verdict did not
// run, so it is `rejected` with `unavailable: true`; a reviewer answer that rejects the content is `rejected` alone.
function reviewSkillWithCli(candidate, { env = process.env, runner } = {}) {
  const run = runner || installLib.runSkillBin
  const unavailable = (reason) => ({ verdict: 'rejected', reasons: [reason], unavailable: true })
  const folder = path.join(candidate.dir, '.agents', 'skills', candidate.name)
  const files = Array.isArray(candidate.files) ? candidate.files : []
  const message = [
    `Review the downloaded skill "${candidate.name}" (from ${candidate.source || 'an unknown source'}) searched for the topic "${candidate.topic}".`,
    `Its folder is ${folder}.`,
    'Read with Read every file of this list, one by one, then give your verdict as one JSON object:',
    ...files.map((rel) => `- ${rel}`),
  ].join('\n')
  let response = null
  try {
    response = run('claude', ['--print', '--agent', 'aether:skill-reviewer', '--model', 'sonnet', message], {
      cwd: candidate.dir,
      timeoutMs: REVIEW_TIMEOUT_MS,
      env,
    })
  } catch (err) {
    return unavailable(`the reviewer did not run: ${errorText(err)}`)
  }
  if (!response || response.timedOut) return unavailable('the reviewer timed out')
  if (response.error || response.status !== 0) {
    const detail = String(response.stderr || (response.error && response.error.message) || `exit ${response.status}`).trim().split('\n')[0]
    return unavailable(`the reviewer did not run: ${detail}`)
  }
  const output = String(response.stdout || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const block = output.match(/\{[\s\S]*\}/)
  let verdict = null
  try {
    verdict = block ? JSON.parse(block[0]) : null
  } catch {
    verdict = null
  }
  if (!verdict || typeof verdict !== 'object') return unavailable('the reviewer gave no explicit verdict')
  if (verdict.verdict === 'approved' && Array.isArray(verdict.reasons) && verdict.reasons.length === 0) {
    return { verdict: 'approved', reasons: [] }
  }
  if (verdict.verdict !== 'approved' && verdict.verdict !== 'rejected') return unavailable('the reviewer gave no explicit verdict')
  const reasons = Array.isArray(verdict.reasons) ? verdict.reasons.filter((entry) => typeof entry === 'string' && entry.trim()) : []
  // An approval with no list of reasons, or with one that says nothing, breaks the contract: it installs nothing, and it is
  // no verdict against the content either, so it is never kept as a rejection of it (issue #374, finding 16).
  if (verdict.verdict === 'approved' && reasons.length === 0) return unavailable('the reviewer approved without its empty list of reasons')
  return { verdict: 'rejected', reasons: reasons.length > 0 ? reasons : ['the reviewer did not approve the skill'] }
}

// Calls the reviewer and reads its answer. `unavailable` marks a reviewer that did not run or gave no verdict (it
// threw, answered nothing, or flagged itself unavailable): that is no content rejection, so nothing is recorded.
function reviewWith(reviewer, candidate) {
  let answer
  try {
    answer = reviewer(candidate)
  } catch (err) {
    return { approved: false, unavailable: true, reasons: [`the reviewer failed: ${errorText(err)}`] }
  }
  if (answer && answer.verdict === 'approved') return { approved: true, unavailable: false, reasons: [] }
  const reasons = answer && Array.isArray(answer.reasons) ? answer.reasons.filter((entry) => typeof entry === 'string') : []
  const noVerdict = !answer || typeof answer !== 'object' || answer.verdict !== 'rejected'
  const unavailable = noVerdict || answer.unavailable === true
  const fallback = unavailable ? 'the reviewer gave no explicit verdict' : 'the reviewer did not approve the skill'
  return { approved: false, unavailable, reasons: reasons.length > 0 ? reasons : [fallback] }
}

// The skill targets of one pending `skills add` command: { source, name } for each source. `name` is null when the
// command names no skill, which no install can resolve.
function skillTargets(command) {
  const install = skillRules.parseInstall(command)
  if (!install) return []
  const tokens = String(command).split(/\s+/)
  const flag = tokens.findIndex((token) => token === '--skill' || token === '-s')
  const named = flag >= 0 && tokens[flag + 1] ? tokens[flag + 1] : null
  return install.sources.map((raw) => {
    const at = raw.lastIndexOf('@')
    const fromSource = at > 0 && !raw.slice(at + 1).includes('/') ? raw.slice(at + 1) : null
    return { source: fromSource ? raw.slice(0, at) : raw, name: named || fromSource }
  })
}

// A global install (-g), or one that writes into a personal skills folder, is never drained into the project (finding 13).
// A file write into such a folder (`Write <home>/.agents/skills/...`) parses as no install, so the path is checked for it too (finding 6).
function isPersonalInstall(command, home) {
  const install = skillRules.parseInstall(command)
  if (install && install.global) return true
  const text = String(command)
  return ['.agents/skills', '.claude/skills'].some((rel) => text.includes(path.join(home, rel)) || text.includes(`~/${rel}`))
}

function skillFolder(root, name) {
  return path.join(root, '.agents', 'skills', name)
}

function isSkillFolder(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function projectSkillNames(root) {
  try {
    return fs.readdirSync(path.join(root, '.agents', 'skills'))
  } catch {
    return []
  }
}

// One pending target: verified when already installed, else downloaded, cache-checked, code-reviewed, reviewed and
// installed in the owner's project or rejected into rejected.jsonl. Answers true when the target is settled (its
// pending entry may go), false when it must wait for a retry (no name, a bad source, a failed download). The owner's
// project is the main checkout (`mainRoot`), where pending.jsonl lives: a skill already there is verified, not
// downloaded again, and a missing one is installed there, whatever the worktree of the cwd (finding 11).
function drainTarget(target, ctx) {
  const { name, source } = target
  const { root, mainRoot, home, dataDir, env, runner, reviewer, result } = ctx
  if (!name || !installLib.ID_PATTERN.test(name)) {
    result.errors.push(`skill-install of "${source}" names no valid skill: kept in the owner's list`)
    return false
  }
  if (isSkillFolder(skillFolder(root, name)) || isSkillFolder(skillFolder(mainRoot, name))) {
    result.verified.push(name)
    return true
  }
  if (!SOURCE_PATTERN.test(source)) {
    result.errors.push(`${name}: invalid source "${source}": not downloaded`)
    return false
  }
  const downloaded = installLib.fetchForReview({ source, name, env, runner, root: root })
  if (!downloaded.ok) {
    result.errors.push(`${name}: ${downloaded.errors.join('; ')}`)
    return false
  }
  const discard = () => {
    installLib.removeDir(downloaded.dir)
    installLib.removeReviewRootIfEmpty(root)
  }
  const cached = dataDir ? isHashRejected(dataDir, downloaded.hash) : null
  if (cached) {
    discard()
    result.rejected.push({ name, source, reasons: cached.reasons.length > 0 ? cached.reasons : ['rejected before: same content'] })
    return true
  }
  const skillDir = path.join(downloaded.dir, '.agents', 'skills', name)
  const topic = { id: name, label: name.split('-').join(' '), skillKeywords: [name] }
  let code
  try {
    code = design.codeReview(skillDir, { topic, installedNames: projectSkillNames(root), acceptedKeys: [] })
  } catch (err) {
    // A code stage that failed judged nothing: no verdict is cached and the owner's entry waits for a retry (finding 7).
    discard()
    result.errors.push(`${name}: the code stage failed: ${errorText(err)}`)
    return false
  }
  // `durable` holds the reasons about the content alone; the reasons about the topic or the installed skills are reported only (finding 7).
  const rejectWith = (reasons, durable = reasons) => {
    discard()
    if (dataDir && durable.length > 0) {
      recordRejection(dataDir, { hash: downloaded.hash, name, source, topic: name, repo: root, reasons: durable, time: Date.now() })
    }
    result.rejected.push({ name, source, reasons })
    return true
  }
  if (!code.ok) return rejectWith(code.problems, Array.isArray(code.durable) ? code.durable : [])
  const files = installLib.listEntries(skillDir).filter((entry) => entry.kind === 'file').map((entry) => entry.rel).sort()
  const review = reviewWith(reviewer, { name, source, topic: name, dir: downloaded.dir, files })
  if (!review.approved && review.unavailable) {
    // The reviewer did not run: nothing is recorded against the content, and the owner's entry waits for a retry.
    discard()
    result.errors.push(`${name}: ${review.reasons.join('; ')}`)
    return false
  }
  if (!review.approved) return rejectWith(review.reasons)
  const copied = installLib.copyReviewed({ from: skillDir, name, hash: downloaded.hash, projectRoot: mainRoot, home })
  discard()
  if (!copied.ok) {
    result.errors.push(`${name}: ${copied.errors.join('; ')}`)
    return false
  }
  if (dataDir) {
    recordInstall(dataDir, { time: Date.now(), session: null, source, scope: 'project', repo: mainRoot, name, path: skillFolder(mainRoot, name), hash: copied.hash })
  }
  const lockWarning = installLib.updateSkillsLock(mainRoot, { name, source, hash: copied.hash })
  if (lockWarning) result.errors.push(`${name}: ${lockWarning}`)
  result.installed.push({ name, source, project: mainRoot, uninstallCmd: uninstallCommand(name) })
  return true
}

// Resolves the owner's `skill-install` entries of <mainRoot>/.aether/pending.jsonl in that project. Verified,
// installed and rejected entries leave the list; a failed one stays for the next drain.
function drainPendingSkills({ cwd, home = os.homedir(), dataDir, env = process.env, runner, reviewer } = {}) {
  const skipped = notAProjectReason(cwd, home)
  if (skipped) return { installed: [], verified: [], rejected: [], errors: [], removed: 0, kept: [], skipped }
  const paths = projectPaths(cwd)
  const reviewFn = reviewer || ((candidate) => reviewSkillWithCli(candidate, { env, runner }))
  const result = { installed: [], verified: [], rejected: [], errors: [], removed: 0, kept: [] }
  const ctx = { root: paths.worktree, mainRoot: paths.mainRoot, home, dataDir, env, runner, reviewer: reviewFn, result }
  const entries = readPending(paths.mainRoot).filter((entry) => entry.class === 'skill-install')
  for (const entry of entries) {
    if (isPersonalInstall(entry.command, home)) {
      // A global install, or one that writes a personal skills folder, is the owner's own choice: it stays in the list.
      result.kept.push(entry.command)
      continue
    }
    const targets = skillTargets(entry.command)
    if (targets.length === 0) {
      result.errors.push(`skill-install entry without a source: kept in the owner's list`)
      continue
    }
    let settled = true
    for (const target of targets) {
      try {
        if (!drainTarget(target, ctx)) settled = false
      } catch (err) {
        result.errors.push(`${target.name || target.source}: ${errorText(err)}`)
        settled = false
      }
    }
    if (settled) {
      const same = JSON.stringify(entry)
      result.removed += removePending(paths.mainRoot, (parsed) => JSON.stringify(parsed) === same)
    }
  }
  return result
}

// The search lock of one repository (finding 12): an exclusive file under the data directory that holds the pid of the
// run. A lock whose pid is no longer alive is stale and is taken over.
function lockPath(dataDir, repo) {
  const key = crypto.createHash('sha256').update(String(repo)).digest('hex').slice(0, 16)
  return path.join(dataDir, 'skills', `auto-search-${key}.lock`)
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err) && err.code === 'EPERM'
  }
}

// Answers a release handle, or null while another live run holds the lock.
function acquireSearchLock(dataDir, repo) {
  const file = lockPath(dataDir, repo)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx')
      try {
        fs.writeSync(fd, String(process.pid))
      } finally {
        fs.closeSync(fd)
      }
      return {
        release() {
          try {
            if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true })
          } catch {}
        },
      }
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err
    }
    let holder = NaN
    try {
      holder = Number(fs.readFileSync(file, 'utf8').trim())
    } catch {}
    if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) return null
    try {
      fs.rmSync(file, { force: true })
    } catch {}
  }
  return null
}

// The topic of a search error (`topic <id>: ...`), or null.
function topicOfError(message) {
  const match = /^topic (.+?): /.exec(String(message))
  return match ? match[1] : null
}

// A run that finds the repository's lock held by another live run waits for it (finding 8): it polls every few seconds
// for up to 15 minutes, in the background process that runs it, so no session waits. `lockWait` overrides the wait in
// tests. When the wait runs out, the run is recorded with the error below, so the notice and the brief show it.
const SEARCH_LOCK_WAIT = { timeoutMs: 15 * 60 * 1000, intervalMs: 5 * 1000 }
const SKIPPED_MESSAGE = 'skill search skipped: another search held the lock'

// Sleeps the thread without spinning (Atomics.wait on a private cell): the waiting run is a background process.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}

// Answers a release handle once the lock is free, or null when it stays held past the wait.
function acquireSearchLockWaiting(dataDir, repo, lockWait) {
  const wait = { ...SEARCH_LOCK_WAIT, sleep: sleepSync, ...(lockWait || {}) }
  const deadline = Date.now() + wait.timeoutMs
  for (;;) {
    const lock = acquireSearchLock(dataDir, repo)
    if (lock) return lock
    const left = deadline - Date.now()
    if (left <= 0) return null
    wait.sleep(Math.min(wait.intervalMs, left))
  }
}

// Searches the topics of the rule (at most 3), reviews each best candidate and installs it or discards it.
// Records the run in auto-runs.jsonl. Never throws: a network or CLI failure is one of the run's errors.
// The run holds the repository's search lock; when another live run holds it, this run waits for it, and a wait that
// runs out records the run as skipped (`busy`, with SKIPPED_MESSAGE) without a search.
function runAutoSkills(options = {}) {
  const { cwd, dataDir, trigger = 'startup', session = null, lockWait, home = os.homedir() } = options
  // Outside a project nothing is searched, drained or installed, and no run is recorded (finding 8).
  const skipped = notAProjectReason(cwd, home)
  if (skipped) return { installed: [], rejected: [], errors: [], drainErrors: [], skipped }
  if (!dataDir) return searchAndInstall(options)
  const { worktree, mainRoot } = projectPaths(cwd)
  let lock = null
  try {
    lock = acquireSearchLockWaiting(dataDir, mainRoot, lockWait)
  } catch (err) {
    return { installed: [], rejected: [], errors: [`search lock failed: ${errorText(err)}`] }
  }
  if (!lock) {
    const errors = [SKIPPED_MESSAGE]
    recordAutoRun(dataDir, { time: Date.now(), repo: mainRoot, project: worktree, trigger, session, installed: [], rejected: [], errors, drainErrors: [] })
    return { installed: [], rejected: [], errors, drainErrors: [], busy: true }
  }
  try {
    return searchAndInstall(options)
  } finally {
    lock.release()
  }
}

function searchAndInstall({ cwd, text = '', trigger = 'startup', home = os.homedir(), dataDir, env = process.env, runner, reviewer, session = null } = {}) {
  const paths = projectPaths(cwd)
  // One root for the search and the drain: the worktree of the cwd, where the session and its delegates work (finding 14).
  const root = paths.worktree
  const reviewFn = reviewer || ((candidate) => reviewSkillWithCli(candidate, { env, runner }))
  const out = { installed: [], rejected: [], errors: [], drainErrors: [] }
  // The drain's messages are kept apart from the search's errors (seventh review, finding 9): an entry the drain keeps for the
  // owner repeats on every run, and it is pending, never the search's failure.
  const drainErrors = []
  try {
    const drained = drainPendingSkills({ cwd, home, dataDir, env, runner, reviewer: reviewFn })
    out.installed.push(...drained.installed)
    out.rejected.push(...drained.rejected)
    drainErrors.push(...drained.errors)
  } catch (err) {
    drainErrors.push(`drain failed: ${errorText(err)}`)
  }
  // One state per run, so each run keeps its own cap of installs; the state file is removed when the run ends.
  const feature = `auto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const installedTopics = new Set()
  const failedTopics = new Set()
  // A topic that had a candidate the code stage or the reviewer rejected has an answer: it is not recorded as unfound (C6).
  const rejectedTopics = new Set()
  try {
    // A topic searched with no eligible candidate is skipped for seven days, so the next topics take its place (finding 2).
    const unfound = unfoundTopics(dataDir, { repo: paths.mainRoot, now: Date.now() })
    const topics = deriveTopics({ cwd, text, home, dataDir }).filter((topic) => !unfound.has(topic.id)).slice(0, MAX_TOPICS)
    if (topics.length > 0) {
      const found = design.findForDesign({ cwd, feature, home, dataDir, env, runner, ruleTopics: topics, scoutTopics: [], now: Date.now() })
      out.errors.push(...found.errors)
      // The code stage rejects a candidate before any reviewer runs; its rejection is reported like the reviewer's (finding 3).
      for (const entry of found.rejected || []) {
        out.rejected.push({ name: entry.name, source: entry.source, reasons: entry.reasons })
        // Only a rejection that answers the topic counts; a topic or run reason skips one result, and the topic may still have no answer.
        if (entry.topic && entry.settles) rejectedTopics.add(entry.topic)
      }
      // Every search error, an unreadable answer too, is retried next time: only a valid absence of results is an answer
      // that the unfound record keeps for seven days.
      for (const message of found.errors) {
        const id = topicOfError(message)
        if (id) failedTopics.add(id)
      }
      for (const candidate of found.candidates) {
        const review = reviewWith(reviewFn, candidate)
        if (review.approved) {
          const done = design.installForDesign({ cwd, feature, id: candidate.id, home, dataDir, env, now: Date.now() })
          if (done.ok) {
            installedTopics.add(candidate.topic)
            out.installed.push({ name: done.name, source: candidate.source, project: root, uninstallCmd: uninstallCommand(done.name) })
          } else {
            failedTopics.add(candidate.topic)
            out.errors.push(...done.errors)
          }
        } else if (review.unavailable) {
          // The reviewer did not run: the candidate's folder goes, nothing is recorded, and a later search may review it.
          installLib.removeDir(candidate.dir)
          installLib.removeReviewRootIfEmpty(root)
          failedTopics.add(candidate.topic)
          out.errors.push(`${candidate.name}: ${review.reasons.join('; ')}`)
        } else {
          design.discardForDesign({ id: candidate.id, cwd, dataDir, reasons: review.reasons })
          out.rejected.push({ name: candidate.name, source: candidate.source, reasons: review.reasons })
          rejectedTopics.add(candidate.topic)
        }
      }
      // Only a topic with no answer at all is unfound: no install, no failure, no candidate rejected by the code stage or the
      // reviewer. A topic whose only answer is a rejection on record (a cache hit, `found.cached`) has an answer: it is not
      // unfound, so the next automatic search looks at it again and reviews its content if it changed (spec 060 C6, R9).
      // Every other topic with no result is unfound and skipped for seven days (seventh review, finding 2).
      if (dataDir) {
        const cachedTopics = new Set((found.cached || []).map((entry) => entry.topic))
        for (const id of found.topics) {
          if (installedTopics.has(id) || failedTopics.has(id) || rejectedTopics.has(id) || cachedTopics.has(id)) continue
          recordUnfoundTopic(dataDir, { repo: paths.mainRoot, topic: id, time: Date.now() })
        }
      }
    }
  } catch (err) {
    out.errors.push(`search failed: ${errorText(err)}`)
  } finally {
    if (dataDir) {
      try {
        fs.rmSync(path.join(dataDir, 'skills', 'design-state', `${feature}.json`), { force: true })
      } catch {}
    }
  }
  out.drainErrors.push(...drainErrors)
  recordAutoRun(dataDir, {
    time: Date.now(),
    repo: paths.mainRoot,
    project: root,
    trigger,
    session,
    installed: out.installed,
    rejected: out.rejected,
    errors: out.errors,
    drainErrors: out.drainErrors,
  })
  return out
}

function defaultSpawner(cmd, args, opts) {
  return spawn(cmd, args, opts)
}

// Starts `aether-plan skills auto` in the background and returns at once. Off when AETHER_AUTO_SKILLS is 0.
function spawnAutoSkills({ cwd, text = '', trigger = 'startup', session = null, dataDir, env = process.env, spawner } = {}) {
  if (env.AETHER_AUTO_SKILLS === '0') return { launched: false }
  if (!TRIGGERS.includes(trigger)) return { launched: false }
  const bin = path.join(__dirname, '..', 'bin', 'aether-plan')
  const args = [bin, 'skills', 'auto', '--trigger', trigger]
  if (typeof text === 'string' && text.trim()) args.push('--text', text.slice(0, MAX_TEXT_CHARS))
  if (typeof session === 'string' && session.trim()) args.push('--session', session)
  const childEnv = dataDir ? { ...env, AETHER_DATA_DIR: dataDir } : { ...env }
  try {
    const child = (spawner || defaultSpawner)(process.execPath, args, { cwd: cwd || process.cwd(), detached: true, stdio: 'ignore', env: childEnv })
    // A failed spawn (EAGAIN, ENOMEM, a missing cwd) is reported as an 'error' event on a later tick, not as a throw:
    // without a listener it would crash the caller (spec 060, sixth review, finding 11).
    if (child && typeof child.on === 'function') child.on('error', () => {})
    child.unref()
    return { launched: true }
  } catch {
    return { launched: false }
  }
}

// How many background runs the project has recorded: the cursor of the startup notice (see markStartupNoticeShown).
function autoRunCount({ dataDir, repo } = {}) {
  if (!dataDir) return 0
  return readAutoRuns(dataDir, repo ? { repo } : {}).length
}

// The line of the session start is bounded so that it always fits (finding 14): a few names per group, the rest counted as
// `(+K more)`, one short reason per rejection and a cut message.
const NOTICE_MAX_NAMES = 5
const NOTICE_REASON_CHARS = 80
const NOTICE_MESSAGE_CHARS = 200
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 3)}...` : text)

// One recorded message: a text, or an object with its topic and its detail.
function messageText(item) {
  if (!item || typeof item !== 'object') return oneLine(item)
  return [item.topic, item.message || item.error || item.reason].map(oneLine).filter(Boolean).join(': ')
}

// What the recorded background runs did, in one line (R10): the only formatter of that record, so the session start and the
// closing brief (`aether-report --skills --line`) say it with the same words (issue #374, finding 18). It gives each installed
// skill with its project and the command that removes it, each rejected skill with its reasons, the newest search failure and
// the newest entry that the drain left waiting, which is never a failure of the search (seventh review, finding 9). A retry
// repeats what an earlier run said, so each one is said once and the other messages are counted. `bounded` cuts the line for
// the session start; `launched` adds that a search started in the background. Empty when there is nothing to say.
function autoRunsLine(runs, { bounded = false, launched = false } = {}) {
  const installed = new Map()
  const rejected = new Map()
  const failures = new Set()
  const pending = new Set()
  const list = (value) => (Array.isArray(value) ? value : [])
  // The latest message goes last, whether or not an earlier run said it too.
  const latest = (messages, item) => {
    const text = messageText(item)
    messages.delete(text)
    if (text) messages.add(text)
  }
  for (const run of runs) {
    for (const item of list(run.installed)) {
      const name = oneLine(item && typeof item === 'object' ? item.name : item)
      const project = oneLine((item && item.project) || run.project || run.repo)
      // The command recorded with the install, or the full one when the run has none or has the older one, which left the
      // project link behind (finding 15).
      const recorded = oneLine(item && item.uninstallCmd)
      const uninstall = recorded && recorded !== `rm -rf .agents/skills/${name}` ? recorded : uninstallCommand(name)
      if (name) installed.set(`${name}\0${project}`, `${name} (${project ? `${project}: ` : ''}${uninstall})`)
    }
    for (const item of list(run.rejected)) {
      const name = oneLine(item && typeof item === 'object' ? item.name : item)
      const reasons = list(item && item.reasons).map(oneLine).filter(Boolean)
      const said = bounded ? reasons.slice(0, 1).map((reason) => clip(reason, NOTICE_REASON_CHARS)) : reasons
      if (name) rejected.set(name, said.length > 0 ? `${name} (${said.join(', ')})` : name)
    }
    for (const item of list(run.errors)) latest(failures, item)
    for (const item of list(run.drainErrors)) latest(pending, item)
  }
  const names = (group) => {
    const all = [...group.values()]
    const shown = bounded ? all.slice(0, NOTICE_MAX_NAMES) : all
    return [...shown, ...(all.length > shown.length ? [`(+${all.length - shown.length} more)`] : [])].join(', ')
  }
  const newest = (messages) => {
    const text = [...messages].at(-1)
    return `${bounded ? clip(text, NOTICE_MESSAGE_CHARS) : text}${messages.size > 1 ? ` (+${messages.size - 1} more)` : ''}`
  }
  const parts = []
  if (installed.size > 0) parts.push(`installed ${names(installed)}`)
  if (rejected.size > 0) parts.push(`rejected ${names(rejected)}`)
  if (failures.size > 0) parts.push(`the search failed: ${newest(failures)}`)
  if (pending.size > 0) parts.push(`pending: ${newest(pending)}`)
  if (launched) parts.push('a skill search started in the background')
  return parts.length > 0 ? `Aether skills: ${parts.join('; ')}.` : ''
}

// The line of the session start (R10, finding 12): the background runs of the project that the last shown notice did not
// cover (every run after the cursor, `through` at most). A run that found nothing is covered too, but says nothing, so an
// install is never hidden by an empty run that follows it.
function startupAutoNotice({ dataDir, repo, launched = false, through } = {}) {
  const runs = dataDir ? readAutoRuns(dataDir, repo ? { repo } : {}) : []
  const end = Number.isInteger(through) ? Math.min(through, runs.length) : runs.length
  const start = Math.min(noticeShownRuns(dataDir, { repo }), end)
  return autoRunsLine(runs.slice(start, end).filter(Boolean), { bounded: true, launched })
}

// Marks the runs up to `through` (the count of autoRunCount taken before the notice was built) as shown, so the next
// startup starts after them (finding 12). The session start calls it only when the notice was not trimmed away.
function markStartupNoticeShown({ dataDir, repo, through } = {}) {
  if (!dataDir) return false
  const runs = Number.isInteger(through) ? through : autoRunCount({ dataDir, repo })
  return recordNoticeShown(dataDir, { repo: repo ?? null, runs, time: Date.now() })
}

function topicsFor({ cwd, feature, documentPath, text, home, dataDir }) {
  const intentPath = feature ? path.join(feature, 'intent.md') : null
  return deriveTopics({ cwd, text, intentPath, documentPath, home, dataDir })
}

// `skills topics|auto|drain` as one JSON line. Usage errors exit 1; a run's result exits 0.
function main(argv, { cwd = process.cwd(), stdout = process.stdout, env = process.env } = {}) {
  const fail = (message) => {
    stdout.write(JSON.stringify({ ok: false, errors: [message || USAGE], warnings: [] }) + '\n')
    return 1
  }
  const args = Array.isArray(argv) ? argv : []
  const rest = args[0] === 'skills' ? args.slice(1) : args
  const [sub, ...tail] = rest
  const home = env.HOME || os.homedir()
  const dataDir = runLib.dataDir(env)
  const flags = (list, allowed) => {
    const values = {}
    const positional = []
    for (let i = 0; i < list.length; i++) {
      if (list[i].startsWith('--')) {
        if (!allowed.includes(list[i]) || i + 1 >= list.length) return null
        values[list[i]] = list[++i]
      } else {
        positional.push(list[i])
      }
    }
    return { values, positional }
  }
  try {
    if (sub === 'drain') {
      if (tail.length > 0) return fail()
      stdout.write(JSON.stringify({ ok: true, ...drainPendingSkills({ cwd, home, dataDir, env }) }) + '\n')
      return 0
    }
    if (sub === 'auto') {
      const parsed = flags(tail, ['--trigger', '--text', '--session'])
      if (!parsed || parsed.positional.length > 0) return fail()
      const trigger = parsed.values['--trigger'] || 'startup'
      if (!TRIGGERS.includes(trigger)) return fail(`unknown trigger "${trigger}"`)
      const session = parsed.values['--session'] || null
      stdout.write(JSON.stringify({ ok: true, ...runAutoSkills({ cwd, text: parsed.values['--text'] || '', trigger, session, home, dataDir, env }) }) + '\n')
      return 0
    }
    if (sub === 'topics') {
      const parsed = flags(tail, ['--document', '--payload', '--intent'])
      if (!parsed || parsed.positional.length > 1) return fail()
      const feature = parsed.positional[0] || null
      if (feature && !FEATURE_PATTERN.test(feature)) return fail(`invalid feature "${feature}"`)
      let text = parsed.values['--intent'] || ''
      if (parsed.values['--payload']) {
        text = fs.readFileSync(path.resolve(cwd, parsed.values['--payload']), 'utf8')
      }
      const topics = topicsFor({ cwd, feature, documentPath: parsed.values['--document'] || null, text, home, dataDir })
      stdout.write(JSON.stringify({ ok: true, topics, errors: [], warnings: [] }) + '\n')
      return 0
    }
    return fail()
  } catch (err) {
    stdout.write(JSON.stringify({ ok: false, errors: [errorText(err)], warnings: [] }) + '\n')
    return 0
  }
}

module.exports = {
  TRIGGERS,
  MAX_TOPICS,
  USAGE,
  reviewSkillWithCli,
  drainPendingSkills,
  runAutoSkills,
  spawnAutoSkills,
  autoRunsLine,
  startupAutoNotice,
  autoRunCount,
  markStartupNoticeShown,
  skillTargets,
  uninstallCommand,
  lockPath,
  main,
}
