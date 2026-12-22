'use strict'

const fs = require('node:fs')
const path = require('node:path')
const host = require('./project')
const { memoryPaths, readSharedMemory } = require('../core/lib/memory')
const { recordLesson, matchLessons, readLessons, lessonsPath, normalizeScope } = require('../core/lib/lessons')
const { withLock } = require('../core/lib/common')

// Solo datos de una línea. No se interpreta el texto como comandos ni permisos.
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1200 ||
      /[\x00-\x1f\x7f\u2028\u2029]/u.test(value)) throw new Error('Escribe un dato de una sola línea de hasta 1200 caracteres')
  if (/-----BEGIN [^-]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}|\bbearer\s+\S{8,}|\b(?:api[_ -]?key|password|contraseña|token|secret)\s*[:=]\s*\S+/i.test(value)) {
    throw new Error('No se guardan posibles credenciales')
  }
  return value.trim()
}
function scopeOf(scope) {
  if (!Array.isArray(scope) || !scope.length || scope.length > 20) throw new Error('Indica un alcance explícito')
  const paths = scope.map(s => {
    const name = text(s)
    if (name.length > 300 || /^[a-z]:/i.test(name) || /[\\`,]/.test(name) ||
        name.replace(/^\.\//, '').split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Usa rutas o patrones relativos al proyecto')
    }
    return name
  })
  return normalizeScope(paths)
}
function safeFile(file) {
  // Incluye la raíz del almacén y todos sus antecesores en la comprobación.
  const {root} = path.parse(file)
  if (!root) throw new Error('El almacén necesita una ruta absoluta')
  host.local(root, path.relative(root, file))
  const stat = fs.lstatSync(file, {throwIfNoEntry:false})
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Archivo de conocimiento no seguro')
  const lock = fs.lstatSync(file+'.lock', {throwIfNoEntry:false})
  if (lock && (!lock.isFile() || lock.nlink !== 1)) throw new Error('Bloqueo no válido')
}
function remember(repo, target, entry) {
  if (!['project','owner'].includes(target)) throw new Error('El destino debe ser project u owner')
  const paths = memoryPaths({cwd:repo.worktree})
  if (paths.mainRoot !== repo.mainRoot) throw new Error('No se pudo identificar el proyecto')
  const file = target === 'project' ? paths.projectMemoryFile : paths.ownerFile
  safeFile(file)
  fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700})
  return withLock(file, () => {
    safeFile(file)
    const c = fs.constants
    const fd = fs.openSync(file, c.O_CREAT | c.O_APPEND | c.O_RDWR | c.O_NOFOLLOW, 0o600)
    try {
      const before = fs.readFileSync(fd, 'utf8')
      const line = '- ' + entry
      const created = !before.split(/\r?\n/).some(l => l.trim() === line || l.trim() === entry)
      if (created) fs.writeFileSync(fd, (before && !before.endsWith('\n') ? '\n' : '') + line + '\n')
      const view = readSharedMemory({cwd:repo.worktree,maxLines:200})[target]
      const visible = host.memoryExcerpt(view).split(/\r?\n/).some(l => l.trim() === line || l.trim() === entry)
      return {saved:true, target, created, visibleAtStartup:visible}
    } finally { fs.closeSync(fd) }
  })
}
function teach(repo, thread, rule, scope) {
  const root = repo.worktree, file = lessonsPath(root)
  safeFile(file)
  // El lector del núcleo tolera líneas dañadas. No perderlas al reescribir el registro.
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim())
    if (readLessons(root).length !== raw.length) throw new Error('Hay lecciones ilegibles. Se conserva el registro sin cambios')
  }
  const {lesson,created} = recordLesson(root, {rule,scope,harness:'codex',jobs:['task:lesson@'+host.hash(thread).slice(0,24)]})
  return {saved:true, target:'.agents/lessons.jsonl', id:lesson.id, scope:lesson.scope, hits:lesson.hits, created}
}
function save(repo, thread, tool, data) {
  host.requireLead(repo,thread)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Faltan datos')
  const fields = Object.keys(data).sort().join(',')
  if (tool === 'save_memory' && fields === 'target,text') return remember(repo,data.target,text(data.text))
  if (tool === 'save_lesson' && fields === 'rule,scope') return teach(repo,thread,text(data.rule),scopeOf(data.scope))
  throw new Error('Operación o parámetros de conocimiento no válidos')
}
function lookup(repo, thread, target, query) {
  host.requireLead(repo,thread)
  if (target === 'lessons') return matchLessons(repo.worktree,{paths:scopeOf([query])})
  if (!['owner','project'].includes(target)) throw new Error('Indica owner o project')
  const needle = text(query).toLowerCase()
  const paths = memoryPaths({cwd:repo.worktree})
  const file = target === 'owner' ? paths.ownerFile : paths.projectMemoryFile
  safeFile(file)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file,'utf8').split(/\r?\n/).filter(s=>s.toLowerCase().includes(needle))
    .slice(-10).map(line=>line.slice(0,1500))
}
module.exports = { save, lookup }
