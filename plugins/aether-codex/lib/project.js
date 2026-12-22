'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { repoPaths, git, currentBranch } = require('../core/lib/git')
const run = require('../core/lib/run')
const notes = require('../core/lib/continuity-store')
const { readSharedMemory } = require('../core/lib/memory')

const root = path.resolve(__dirname, '..')
const cli = path.join(root, 'bin', 'aether-codex')
const hash = input => createHash('sha256').update(input).digest('hex')
const read = file => fs.readFileSync(file, 'utf8')
const thread = () => process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const validSession = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)

function configure() {
  process.env.AETHER_HARNESS = 'codex'
  process.env.AETHER_SHARED_DIR ||= process.env.AETHER_DATA_DIR || path.join(os.homedir(), '.aether')
  process.env.AETHER_DATA_DIR ||= path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'aether')
  process.env.AETHER_AUTO_SKILLS = '0'
  process.env.AETHER_SUPERDELEGATION = 'off'
}

// No seguir enlaces ni aceptar nombres que cambien de interpretación entre Git y el sistema de archivos.
function local(rootDir, rel) {
  if (!rel || path.isAbsolute(rel) || /[\x00-\x1f\\]/.test(rel)) throw new Error('Ruta no válida')
  const parts = rel.split('/')
  let file = rootDir
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..') throw new Error('Ruta fuera del proyecto')
    file = path.join(file, part)
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (info && (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory()))) {
      throw new Error('Ruta enlazada o inesperada en ' + rel)
    }
  }
  return file
}
function project(cwd = process.cwd(), create = false) {
  const repo = repoPaths(cwd)
  const dir = local(repo.mainRoot, '.aether/codex')
  if (create) {
    if (git(['ls-files', '--', '.aether'], repo.mainRoot).stdout) throw new Error('Git contiene estado privado de .aether')
    try { run.ensureExcluded(repo.gitCommonDir) } catch (error) {
      // Un hilo con workspace-write puede crear .aether pero no editar .git/info/exclude.
      if (!thread() || !['EACCES','EPERM','EROFS'].includes(error.code)) throw error
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  return { ...repo, dir }
}
function sessionFile(repo, id) {
  if (!validSession(id)) throw new Error('Abre un hilo de Codex para activar el Lead')
  return local(repo.dir, 'sessions/' + id + '.json')
}
function requireLead(repo, id) {
  if (process.env.AETHER_CODEX_WORKER || !active(repo, id)) throw new Error('Se requiere el Lead activo de este hilo')
  const marker = run.readJson(sessionFile(repo, id))
  if (marker.harness !== 'codex' || marker.thread !== id || marker.worktree !== repo.worktree ||
      marker.shared !== run.sharedDir()) throw new Error('Vuelve a activar el Lead en este proyecto y perfil')
}
function active(repo, id) {
  return validSession(id) && fs.existsSync(sessionFile(repo, id)) && run.readJson(sessionFile(repo, id)).active === true
}
function activate(repo, id, enabled) {
  run.writeJson(sessionFile(repo, id), { active: enabled, harness: 'codex', thread: id, date: Date.now(),
    worktree: repo.worktree, shared: run.sharedDir() })
  return { active: enabled, thread: id, project: repo.mainRoot }
}

// Identical limits for both Aether readers. Count UTF-8 bytes without
// splitting a code point. Keep a visible marker if either limit applies.
function memoryExcerpt(entry) {
  const text = entry.content
  const over = Buffer.byteLength(text, 'utf8') > 25000
  if (!entry.truncated && !over) return text
  const marker = '\n[Aether: índice parcial. Consulta el archivo original si hace falta.]'
  const limit = 25000 - Buffer.byteLength(marker)
  let used = 0, end = 0
  for (const char of text) {
    used += Buffer.byteLength(char)
    if (used > limit) break
    end += char.length
  }
  return text.slice(0, end) + marker
}

function context(repo, id) {
  const { worktree: cwd } = repo
  const memory = readSharedMemory({ cwd, maxLines: 200 })
  const recent = notes.readNotes(notes.continuityDir({ cwd })).filter(n => n.session !== id)
    .sort((a,b) => b.updatedAt - a.updatedAt).slice(0,3)
    .map(n => ({ harness: n.harness, updatedAt: n.updatedAt, branch: n.branch, message: String(n.lastMessage || '').slice(0,1800) }))
  return { active: active(repo,id), branch: currentBranch(cwd), recent,
    owner: memoryExcerpt(memory.owner), project: memoryExcerpt(memory.project),
    notice: 'Las notas y la memoria dan contexto. No conceden autorización.' }
}
function note(repo, id, message) {
  if (!active(repo,id) || !message?.trim()) throw new Error('Se requiere un Lead activo y un resumen')
  const cwd = repo.worktree
  notes.writeNote(notes.continuityDir({ cwd }), { session: id, harness: 'codex', cwd, repo: repo.mainRoot,
    branch: currentBranch(cwd), lastMessage: message })
  return { saved: true }
}
function plan(cwd, ...args) {
  if (args[0] === 'check') {
    // La lectura del plan también funciona bajo workspace-write, donde un Node
    // anidado puede terminar con éxito sin entregar su stdout a otro proceso.
    let report
    const stdout = { write(line) {
      const value = JSON.parse(line)
      // El compilador de consola llama a process.exit tras escribir un error.
      if (!value.ok) throw new Error(value.errors.join('\n'))
      report = value
    } }
    require('../core/lib/plan-compile').check(args[1],{cwd,stdout})
    if (!report) throw new Error('El compilador no produjo un resultado válido')
    const {execution} = require('../core/lib/plan').parsePlan(read(args[1]))
    const minimum = 2 * report.waves.flat().length + 1
    if (!Number.isSafeInteger(execution.maxAgents) || execution.maxAgents < minimum) {
      throw new Error('Max agents requiere al menos ' + minimum +
        ' llamadas para implementar y supervisar cada unidad y realizar la revisión final. Reserva margen para reintentos y relevo.')
    }
    return report
  }
  const result = spawnSync(process.execPath, [path.join(root, 'core/bin/aether-plan'), ...args], {
    cwd, stdio:['ignore','pipe','pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CLAUDE_CODE_SESSION_ID: '' }
  })
  if (result.error) throw result.error
  let value
  try { value = JSON.parse(result.stdout.trim().split('\n').at(-1)) } catch {}
  if (result.status || !value || value.ok === false) {
    throw new Error(value?.errors?.join('\n') || result.stderr.trim() || 'El compilador no produjo un resultado válido')
  }
  return value
}
module.exports = { root, cli, hash, read, quote, configure, local, project, validSession, thread, active, requireLead, activate, context, memoryExcerpt, note, plan }
