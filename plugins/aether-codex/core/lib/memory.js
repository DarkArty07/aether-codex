'use strict'

// Cross-harness shared memory store for spec 059: unifies global owner preferences
// (~/.aether/memory/OWNER.md) and per-project Claude/Agy memory (~/.aether/memory/<repoKey>/)
// so Claude Code and Agy CLI read and update the same memory tree through a safe symlink.
// Family: none.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { readTextOrEmpty, writeAtomic } = require('./common.js')
const { memoryDir } = require('./continuity-store.js')
const { repoKey } = require('./exam.js')
const { repoPaths } = require('./git.js')
const { safeRealpath, sharedDir } = require('./run.js')

const OWNER_FILENAME = 'OWNER.md'
const MEMORY_FILENAME = 'MEMORY.md'
const DEFAULT_MAX_LINES = 80
const USAGE = 'usage: aether-memory path | show [--max-lines N] | init-owner | link [--dry-run]'

const OWNER_TEMPLATE = [
  '# Owner memory (~/.aether/memory/OWNER.md)',
  '',
  'Shared cross-harness preferences and instructions for Aether leads (Claude Code, Agy CLI, Codex).',
  'Include this file from ~/.claude/CLAUDE.md with `@~/.aether/memory/OWNER.md`.',
  '',
  '## Preferences',
  '',
].join('\n')

function memoryPaths({ cwd = process.cwd(), env = process.env, home } = {}) {
  let mainRoot
  try {
    mainRoot = repoPaths(cwd).mainRoot
  } catch {
    mainRoot = path.resolve(cwd)
  }
  const effectiveHome = home || (env && env.HOME) || os.homedir()
  const effectiveEnv = home ? { ...(env || {}), HOME: effectiveHome } : env
  const sharedBase = path.join(sharedDir(effectiveEnv), 'memory')
  const ownerFile = path.join(sharedBase, OWNER_FILENAME)
  const key = repoKey(mainRoot)
  const projectDir = path.join(sharedBase, key)
  const projectMemoryFile = path.join(projectDir, MEMORY_FILENAME)
  const claudeMemoryDir = memoryDir({ cwd, env: effectiveEnv, home: effectiveHome })

  let claudeState = 'missing'
  let symlinkTarget = null
  let resolvedTarget = null
  try {
    const stat = fs.lstatSync(claudeMemoryDir)
    if (stat.isSymbolicLink()) {
      claudeState = 'symlink'
      symlinkTarget = fs.readlinkSync(claudeMemoryDir)
      resolvedTarget = path.resolve(path.dirname(claudeMemoryDir), symlinkTarget)
    } else if (stat.isDirectory()) {
      claudeState = 'directory'
    } else {
      claudeState = 'file'
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err
  }

  const linked =
    claudeState === 'symlink' &&
    resolvedTarget !== null &&
    safeRealpath(resolvedTarget) === safeRealpath(projectDir)

  return {
    mainRoot,
    repoKey: key,
    sharedBase,
    ownerFile,
    projectDir,
    projectMemoryFile,
    claudeMemoryDir,
    claudeState,
    symlinkTarget,
    linked,
  }
}

function readBoundedFile(file, maxLines) {
  if (!fs.existsSync(file)) {
    return { path: file, exists: false, content: '', shownLines: 0, totalLines: 0, truncated: false }
  }
  const normalized = readTextOrEmpty(file).replace(/\r\n/g, '\n')
  const lines = normalized === '' ? [] : normalized.replace(/\n$/, '').split('\n')
  const truncated = lines.length > maxLines
  const shown = truncated ? lines.slice(0, maxLines) : lines
  return {
    path: file,
    exists: true,
    content: shown.join('\n'),
    shownLines: shown.length,
    totalLines: lines.length,
    truncated,
  }
}

function readSharedMemory({ cwd = process.cwd(), env = process.env, home, maxLines = DEFAULT_MAX_LINES } = {}) {
  const paths = memoryPaths({ cwd, env, home })
  return {
    paths,
    maxLines,
    owner: readBoundedFile(paths.ownerFile, maxLines),
    project: readBoundedFile(paths.projectMemoryFile, maxLines),
  }
}

function initOwner({ cwd = process.cwd(), env = process.env, home } = {}) {
  const paths = memoryPaths({ cwd, env, home })
  if (fs.existsSync(paths.ownerFile)) {
    return { ownerFile: paths.ownerFile, created: false }
  }
  fs.mkdirSync(path.dirname(paths.ownerFile), { recursive: true })
  writeAtomic(paths.ownerFile, OWNER_TEMPLATE)
  return { ownerFile: paths.ownerFile, created: true }
}

function collectTree(rootDir) {
  const dirs = []
  const items = []
  function walk(absDir, relPrefix) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = relPrefix ? path.posix.join(relPrefix, entry.name) : entry.name
      const fullPath = path.join(absDir, entry.name)
      if (entry.isSymbolicLink()) {
        items.push({ rel, kind: 'symlink', fullPath, linkTarget: fs.readlinkSync(fullPath) })
      } else if (entry.isDirectory()) {
        dirs.push(rel)
        walk(fullPath, rel)
      } else if (entry.isFile()) {
        items.push({ rel, kind: 'file', fullPath })
      } else {
        items.push({ rel, kind: 'other', fullPath })
      }
    }
  }
  walk(rootDir, '')
  return { dirs, items }
}

function linkClaudeMemory({ cwd = process.cwd(), env = process.env, home, dryRun = false } = {}) {
  const paths = memoryPaths({ cwd, env, home })
  if (paths.linked) {
    return {
      status: 'already-linked',
      dryRun,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      target: paths.symlinkTarget,
      copied: 0,
      identical: 0,
      conflicts: [],
    }
  }
  if (paths.claudeState === 'symlink') {
    return {
      status: 'foreign-symlink',
      dryRun,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      target: paths.symlinkTarget,
      copied: 0,
      identical: 0,
      conflicts: [],
    }
  }
  if (paths.claudeState === 'file') {
    return {
      status: 'conflict',
      dryRun,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      copied: 0,
      identical: 0,
      conflicts: ['.'],
    }
  }
  if (paths.claudeState === 'missing') {
    if (!dryRun) {
      fs.mkdirSync(paths.projectDir, { recursive: true })
      fs.mkdirSync(path.dirname(paths.claudeMemoryDir), { recursive: true })
      fs.symlinkSync(paths.projectDir, paths.claudeMemoryDir, 'dir')
    }
    return {
      status: dryRun ? 'dry-run' : 'linked',
      dryRun,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      copied: 0,
      identical: 0,
      conflicts: [],
    }
  }

  const tree = collectTree(paths.claudeMemoryDir)
  const toCopy = []
  const identical = []
  const conflicts = []

  for (const relDir of tree.dirs) {
    const dstDir = path.join(paths.projectDir, ...relDir.split('/'))
    try {
      const dstStat = fs.lstatSync(dstDir)
      if (!dstStat.isDirectory() || dstStat.isSymbolicLink()) conflicts.push(relDir)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err
    }
  }

  for (const item of tree.items) {
    if (item.kind === 'other') {
      conflicts.push(item.rel)
      continue
    }
    const dst = path.join(paths.projectDir, ...item.rel.split('/'))
    let dstStat = null
    try {
      dstStat = fs.lstatSync(dst)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err
    }
    if (!dstStat) {
      toCopy.push(item)
      continue
    }
    if (dstStat.isDirectory()) {
      conflicts.push(item.rel)
      continue
    }
    if (item.kind === 'symlink') {
      if (!dstStat.isSymbolicLink() || fs.readlinkSync(dst) !== item.linkTarget) {
        conflicts.push(item.rel)
      } else {
        identical.push(item.rel)
      }
      continue
    }
    if (!dstStat.isFile()) {
      conflicts.push(item.rel)
      continue
    }
    if (fs.readFileSync(item.fullPath).equals(fs.readFileSync(dst))) {
      identical.push(item.rel)
    } else {
      conflicts.push(item.rel)
    }
  }

  if (conflicts.length > 0) {
    return {
      status: 'conflict',
      dryRun,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      copied: toCopy.length,
      identical: identical.length,
      conflicts,
    }
  }

  if (dryRun) {
    return {
      status: 'dry-run',
      dryRun: true,
      claudeMemoryDir: paths.claudeMemoryDir,
      projectDir: paths.projectDir,
      copied: toCopy.length,
      identical: identical.length,
      conflicts: [],
    }
  }

  fs.mkdirSync(paths.projectDir, { recursive: true })
  for (const relDir of tree.dirs) {
    fs.mkdirSync(path.join(paths.projectDir, ...relDir.split('/')), { recursive: true })
  }
  for (const item of toCopy) {
    const dst = path.join(paths.projectDir, ...item.rel.split('/'))
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    if (item.kind === 'symlink') {
      fs.symlinkSync(item.linkTarget, dst)
    } else {
      fs.copyFileSync(item.fullPath, dst)
    }
  }

  const backupDir = `${paths.claudeMemoryDir}.aether-bak-${process.pid}-${Date.now()}`
  fs.renameSync(paths.claudeMemoryDir, backupDir)
  try {
    fs.symlinkSync(paths.projectDir, paths.claudeMemoryDir, 'dir')
  } catch (err) {
    try {
      fs.renameSync(backupDir, paths.claudeMemoryDir)
    } catch {
      // keep backup if restore fails so no files vanish
    }
    throw err
  }
  fs.rmSync(backupDir, { recursive: true, force: true })

  return {
    status: 'linked',
    dryRun: false,
    claudeMemoryDir: paths.claudeMemoryDir,
    projectDir: paths.projectDir,
    copied: toCopy.length,
    identical: identical.length,
    conflicts: [],
  }
}

function startupNotice(cwd, { env = process.env, home, spanish = false } = {}) {
  const paths = memoryPaths({ cwd, env, home })
  if (paths.claudeState !== 'directory' || paths.linked) return ''
  let entries
  try {
    entries = fs.readdirSync(paths.claudeMemoryDir, { withFileTypes: true })
  } catch {
    return ''
  }
  if (!entries.some((entry) => entry.name.endsWith('.md'))) return ''
  return spanish
    ? 'Aether memory: memoria de Claude sin unificar en ~/.aether/memory/ (aether-memory link).'
    : 'Aether memory: Claude project memory not yet linked to ~/.aether/memory/ (aether-memory link).'
}

function main(argv, { cwd = process.cwd(), env = process.env, home, stdout = process.stdout, stderr = process.stderr } = {}) {
  const sub = argv[0]
  if (!sub || !['path', 'show', 'init-owner', 'link'].includes(sub)) {
    stderr.write(`${USAGE}\n`)
    return 2
  }
  try {
    const rest = argv.slice(1)
    let result
    if (sub === 'path') {
      if (rest.length > 0) throw new Error(USAGE)
      result = memoryPaths({ cwd, env, home })
    } else if (sub === 'init-owner') {
      if (rest.length > 0) throw new Error(USAGE)
      result = initOwner({ cwd, env, home })
    } else if (sub === 'show') {
      let maxLines = DEFAULT_MAX_LINES
      for (let i = 0; i < rest.length; i += 2) {
        if (rest[i] !== '--max-lines' || rest[i + 1] === undefined) throw new Error(USAGE)
        const parsed = Number(rest[i + 1])
        if (!Number.isInteger(parsed) || parsed < 1) throw new Error(USAGE)
        maxLines = parsed
      }
      result = readSharedMemory({ cwd, env, home, maxLines })
    } else if (sub === 'link') {
      let dryRun = false
      for (const flag of rest) {
        if (flag !== '--dry-run') throw new Error(USAGE)
        dryRun = true
      }
      result = linkClaudeMemory({ cwd, env, home, dryRun })
    }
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
  OWNER_FILENAME,
  MEMORY_FILENAME,
  DEFAULT_MAX_LINES,
  USAGE,
  memoryPaths,
  readSharedMemory,
  linkClaudeMemory,
  initOwner,
  startupNotice,
  main,
}
