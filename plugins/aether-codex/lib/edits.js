'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { isUtf8 } = require('node:buffer')
const { ownsCover } = require('../core/lib/globs')
const { decide } = require('../core/lib/guard')
const { local } = require('./project')

const protectedName = /(^|\/)(\.git|\.aether[-\w]*|\.codex|\.claude|\.agents|\.ssh|\.env(?:\..*)?|\.npmrc|\.netrc|AGENTS\.md|CLAUDE\.md)(\/|$)/i
const editSchema = {
  type: 'array', items: { type: 'object', properties: {
    op: { type: 'string', enum: ['create','replace','delete'] },
    path: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' }
  } }
}
function writable(role) {
  return ['implementer','writer','examiner'].includes(role)
}
function scope({ role, feature, task, cwd }, filename) {
  if (role === 'examiner') return filename.startsWith('.aether/exam/') && !protectedName.test(filename.slice(13))
  if (protectedName.test(filename)) return false
  if (role === 'writer') return ['plan','spec','tasks'].some(n => filename === 'specs/' + feature + '/' + n + '.md')
  return role === 'implementer' && ownsCover(filename, task.owns, task.generated) &&
    !decide({cwd,agent_type:'aether:implementer',tool_name:'Edit',tool_input:{file_path:filename}})
}
function invalid(message) {
  throw Object.assign(new Error(message), { retryable: false, code: 'POLICY' })
}

// Validar la propuesta completa antes de crear incluso el primer directorio.
function applyEdits(job, edits) {
  if (path.resolve(job.cwd) !== job.cwd) invalid('La raíz debe ser una ruta absoluta normalizada')
  const files = new Map()
  for (const { op, path: rel, before, after } of edits) {
    let file
    try { file = local(job.cwd, rel) } catch { invalid('Ruta insegura en la propuesta') }
    if (!scope(job, rel) || rel.startsWith('-') || rel.includes(':')) invalid('Fuera del alcance de ' + job.role + ' en ' + rel)
    if (!files.has(file)) {
      const info = fs.lstatSync(file, { throwIfNoEntry: false })
      if (info && (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 ** 2)) invalid('Archivo no editable en ' + rel)
      const data = info && fs.readFileSync(file)
      if (data && (!isUtf8(data) || data.includes(0))) invalid('Se requiere texto UTF-8')
      files.set(file, { original: data?.toString() ?? null, text: data?.toString() ?? null })
    }
    const entry = files.get(file)
    if (after.includes('\0')) invalid('La edición contiene datos binarios')
    if (op === 'create' && entry.text === null && !before) entry.text = after
    else if (op === 'delete' && entry.text === before && !after) entry.text = null
    else if (op === 'replace' && entry.text !== null && before && entry.text.includes(before) &&
        entry.text.indexOf(before) === entry.text.lastIndexOf(before)) {
      entry.text = entry.text.replace(before, () => after)
    } else throw new Error('Edición ambigua o desactualizada en ' + rel)
  }
  for (const [file, {text}] of files) {
    for (let parent = path.dirname(file); parent !== job.cwd; parent = path.dirname(parent)) {
      if (files.has(parent)) invalid('Rutas incompatibles')
    }
    if (text !== null && text.length > 4 * 1024 ** 2) invalid('Edición demasiado grande')
  }
  for (const [file, {original, text}] of files) {
    if (original === text) continue
    if (text === null) fs.unlinkSync(file)
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text, {flag: original === null ? 'wx' : 'w'})
    }
  }
}
module.exports = { applyEdits, editSchema, protectedName, writable }
