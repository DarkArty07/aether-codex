'use strict'

// The process helpers of a lane: finding a harness command, the environment a lane may inherit, and the
// kills that stop a lane's processes, by pid file group and by environment marker, and the children of a process
// (descendantsOf), which a run's stop ends with its marked processes. lib/lanes.js asks for them.
// Family: lane.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { isExecutableFile, sleepSync } = require('./common.js')

const KILL_WAIT_MS = 2000
const KILL_POLL_MS = 50

// The absolute path where command is an executable: itself when it is absolute, else the first match on
// PATH. Null when there is none.
function commandPath(command, env = process.env) {
  if (path.isAbsolute(command)) return isExecutableFile(command) ? command : null
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (dir === '') continue
    const file = path.resolve(dir, command)
    if (isExecutableFile(file)) return file
  }
  return null
}

function commandInstalled(command, env = process.env) {
  return commandPath(command, env) !== null
}

// What a lane's runner and agy may inherit. agy needs only HOME and PATH to sign in (agy 1.3.2,
// 2026-10-09); the rest keeps locales, terminals and temporary directories working. Anything named
// like a secret stays out, whatever its prefix: agy ran `env` once, and its output reaches the model.
const ENV_NAMES = ['HOME', 'PATH', 'LANG', 'TERM', 'TMPDIR', 'TZ', 'USER', 'LOGNAME', 'SHELL']
const ENV_PREFIXES = ['LC_', 'XDG_', 'AETHER_']
const ENV_SECRET = /TOKEN|KEY|SECRET/i

// The allowlisted part of env, with AETHER_LANE_CALL set to marker, and the variables that keep the
// owner's credentials out of a lane.
function laneEnv(env, marker) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (ENV_SECRET.test(name)) continue
    if (ENV_NAMES.includes(name) || ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) out[name] = value
  }
  // HOME stays, because each CLI keeps its own login there; these variables keep the owner's git, GitHub,
  // package-registry and cloud credentials out of the lane. A plain git command in a lane cannot reach a remote,
  // which prevents accidents; it does not stop an agent that overrides the setting, as `git -c protocol.allow=always` does.
  const noCredentials = path.join(os.tmpdir(), 'aether-lane-no-credentials')
  Object.assign(out, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'protocol.allow',
    GIT_CONFIG_VALUE_0: 'never',
    GH_CONFIG_DIR: noCredentials,
    DOCKER_CONFIG: noCredentials,
    CLOUDSDK_CONFIG: noCredentials,
    NPM_CONFIG_USERCONFIG: '/dev/null',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    KUBECONFIG: '/dev/null',
  })
  out.AETHER_LANE_CALL = marker
  return out
}

function procRead(pid, name) {
  try {
    return fs.readFileSync(`/proc/${pid}/${name}`, 'utf8')
  } catch {
    return null
  }
}

// The state letter from /proc/<pid>/stat, or null when the process is gone. The command name may hold spaces.
function procState(pid) {
  const stat = procRead(pid, 'stat')
  if (stat === null) return null
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
}

function isRunning(pid) {
  const state = procState(pid)
  return state !== null && state !== 'Z'
}

// The process group from /proc/<pid>/stat, or null when the process is gone.
function procGroup(pid) {
  const stat = procRead(pid, 'stat')
  if (stat === null) return null
  const group = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2])
  return group > 0 ? group : null
}

const MARKER_PREFIX = 'AETHER_LANE_CALL='

// The value of AETHER_LANE_CALL in a process's environment, or null.
function markerOf(pid) {
  const environ = procRead(pid, 'environ')
  if (environ === null) return null
  const entry = environ.split('\0').find((item) => item.startsWith(MARKER_PREFIX))
  return entry === undefined ? null : entry.slice(MARKER_PREFIX.length)
}

function ownedBy(pid, uid) {
  try {
    return fs.statSync(`/proc/${pid}`).uid === uid
  } catch {
    return false
  }
}

// This user's live processes, this one aside, whose AETHER_LANE_CALL is marker or, with prefix,
// starts with it. agy starts its commands in sessions of their own, so the marker every lane process
// inherits is the only thread to all of them. Reads /proc: Linux only.
function markedProcesses(marker, { prefix = false } = {}) {
  if (typeof marker !== 'string' || marker === '') return []
  return scanMarked((value) => (prefix ? value.startsWith(marker) : value === marker))
}

// The live processes of this user whose mark is one of markers or starts with one of prefixes: one pass over /proc for all
// of them, where markedProcesses would make one pass for each.
function markedProcessesOf({ markers = [], prefixes = [] } = {}) {
  const exact = markers.filter((item) => typeof item === 'string' && item !== '')
  const starts = prefixes.filter((item) => typeof item === 'string' && item !== '')
  if (exact.length === 0 && starts.length === 0) return []
  return scanMarked((value) => exact.includes(value) || starts.some((prefix) => value.startsWith(prefix)))
}

// The live processes of this user, this one aside, whose mark matches (see markedProcesses). Reads /proc: Linux only.
function scanMarked(matches) {
  let names
  try {
    names = fs.readdirSync('/proc')
  } catch {
    return []
  }
  const uid = process.getuid()
  const found = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid || !ownedBy(pid, uid)) continue
    const value = markerOf(pid)
    if (value === null || !matches(value)) continue
    if (isRunning(pid)) found.push({ pid, marker: value })
  }
  return found
}

// The pids of every process that descends from pid, whatever its process group or session: a detached child is still
// its parent's child in /proc. Empty for a pid that does not exist, and once the parent is gone its children are
// orphans that no walk finds, which is why a delegate's attempt is also marked (lib/delegate-run.js). Linux only.
function descendantsOf(pid) {
  let names
  try {
    names = fs.readdirSync('/proc')
  } catch {
    return []
  }
  const children = new Map()
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const stat = procRead(name, 'stat')
    if (stat === null) continue
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(Number(name))
  }
  const found = []
  const seen = new Set([pid])
  const queue = [pid]
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

function signalQuietly(target, signal) {
  try {
    process.kill(target, signal)
  } catch {
    // Gone already, or not ours to signal.
  }
}

// Signals each process and its process group, never this process's own group.
function signalMarked(found, signal) {
  const own = procGroup(process.pid)
  for (const { pid } of found) {
    const group = procGroup(pid)
    signalQuietly(pid, signal)
    if (group !== null && group !== 1 && group !== own) signalQuietly(-group, signal)
  }
}

// Ends every process markedProcesses finds, with its process group: SIGTERM, then, after the wait
// killGroup gives, SIGKILL to those still marked and alive. Returns the markers it found, sorted.
function killMarked(marker, { prefix = false } = {}) {
  const found = markedProcesses(marker, { prefix })
  if (found.length === 0) return []
  signalMarked(found, 'SIGTERM')
  const deadline = Date.now() + KILL_WAIT_MS
  while (found.some(({ pid }) => isRunning(pid)) && Date.now() < deadline) sleepSync(KILL_POLL_MS)
  signalMarked(markedProcesses(marker, { prefix }), 'SIGKILL')
  return [...new Set(found.map((entry) => entry.marker))].sort()
}

// Whether pid still has to exit: it runs, or it is a zombie whose parent is another process, which will reap it. A zombie
// of this process is not waited for, since this process reaps its children only when it returns to the event loop.
function awaitingExit(pid) {
  const stat = procRead(pid, 'stat')
  if (stat === null) return false
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  if (fields[0] !== 'Z') return true
  return Number(fields[1]) !== process.pid
}

// Ends the processes of pids, with their process groups: SIGTERM, then SIGKILL after graceMs to those still running.
// It waits until each has exited (see awaitingExit). Only processes of this user are signalled, never this process;
// a pid that is not alive is skipped.
function endProcesses(pids, { graceMs = KILL_WAIT_MS } = {}) {
  const uid = process.getuid()
  const targets = [...new Set(pids)]
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid && isRunning(pid) && ownedBy(pid, uid))
    .map((pid) => ({ pid }))
  if (targets.length === 0) return
  signalMarked(targets, 'SIGTERM')
  const deadline = Date.now() + Math.max(0, Number(graceMs) || 0)
  while (targets.some(({ pid }) => awaitingExit(pid)) && Date.now() < deadline) sleepSync(KILL_POLL_MS)
  signalMarked(targets.filter(({ pid }) => isRunning(pid)), 'SIGKILL')
}

function isLaneProcess(pid, marker) {
  const environ = procRead(pid, 'environ')
  if (environ === null || !environ.split('\0').includes(`AETHER_LANE_CALL=${marker}`)) return false
  return procState(pid) !== 'Z'
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
}

// Stops the process group led by the pid in pidFile, when that process carries the marker in its environment.
function killGroup(pidFile, marker) {
  let text
  try {
    text = fs.readFileSync(pidFile, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { killed: false, pid: null }
    throw err
  }
  fs.rmSync(pidFile, { force: true })
  const pid = Number.parseInt(text, 10)
  if (!(pid > 0)) return { killed: false, pid: null }
  if (!isLaneProcess(pid, marker)) return { killed: false, pid }
  signalGroup(pid, 'SIGTERM')
  const deadline = Date.now() + KILL_WAIT_MS
  while (isRunning(pid) && Date.now() < deadline) sleepSync(KILL_POLL_MS)
  if (isRunning(pid)) signalGroup(pid, 'SIGKILL')
  return { killed: true, pid }
}

module.exports = {
  commandPath,
  commandInstalled,
  descendantsOf,
  endProcesses,
  laneEnv,
  killGroup,
  killMarked,
  markedProcessesOf,
}
