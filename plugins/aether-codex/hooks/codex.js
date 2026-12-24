'use strict'

const fs = require('node:fs')
const path = require('node:path')
const host = require('../lib/project')
const { decide, irreversibleClasses } = require('../core/lib/guard')
const { protectedName } = require('../lib/edits')
const { privateTarget } = require('../lib/private-paths')
const deny = permissionDecisionReason => ({ hookSpecificOutput:{
  hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason
} })

function checkPath(repo, cwd, file) {
  if (!file || typeof file !== 'string') return 'Falta la ruta del archivo'
  const rel = path.relative(repo.worktree,path.resolve(cwd,file))
  try { host.local(repo.worktree,rel) } catch { return 'Ruta fuera del proyecto o enlazada' }
  if (protectedName.test(rel)) return 'Aether protege este archivo de configuración o estado'
  return decide({cwd,agent_type:'aether:lead',tool_name:'Edit',tool_input:{file_path:file}})?.reason
}
function check(repo,cwd,tool,input) {
  if (['apply_patch','ApplyPatch'].includes(tool)) {
    const patch = typeof input === 'string' ? input : input?.patch || input?.input || ''
    const headers = String(patch).split(/\r?\n/).filter(l => l.trimStart().startsWith('*** ') && !/^\*\*\* (Begin Patch|End Patch|End of File)\s*$/.test(l))
    if (!headers.length) return 'Parche sin rutas comprobables'
    for (const line of headers) {
      const match = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line)
      if (!match) return 'Cabecera de parche no reconocida'
      const blocked = checkPath(repo,cwd,match[1].trim())
      if (blocked) return blocked
    }
  } else if (['Edit','Write','MultiEdit','NotebookEdit'].includes(tool)) {
    return checkPath(repo,cwd,input?.file_path || input?.notebook_path)
  } else if (['Bash','shell','exec_command','shell_command'].includes(tool)) {
    const command = input?.command || input?.cmd
    if (typeof command !== 'string') return 'Falta el comando ejecutable'
    if (/--knowledge-server|knowledge-server\.js/.test(command)) return 'Usa las herramientas de memoria del complemento'
    const forbidden = irreversibleClasses(command,cwd)
    if (forbidden.length) return 'El dueño debe ejecutar esta operación protegida (' + forbidden.join(', ') + ')'
    if (/\baether-codex(?:["']|\s)*\s+(?:execute|resume|cleanup)\b/.test(command)) return 'La ejecución requiere la terminal del dueño'
    const target = privateTarget(command)
    if (target?.startsWith('.aether')) return 'Usa node "$AETHER" context para la continuidad o node "$AETHER" status para las ejecuciones'
    if (target === '.git/') return 'Usa los comandos de Git para consultar el historial y el estado del repositorio'
    if (target) return 'Aether bloqueó el acceso directo a un archivo privado de configuración o credenciales'
    if (/\b(?:codex\s+(?:exec|queue)|claude\s+[^|;&]*-p\b|aether-autonomy|aether-plan\s+compile)\b/.test(command)) return 'Prepara el trabajo con Aether y solicita la autorización del dueño'
  } else if (/^mcp__/i.test(tool)) {
    if (!/__(get|read|search|list|find|view|describe|fetch)(?:_|$)/i.test(tool)) return 'La herramienta MCP requiere revisión del dueño'
  } else if (['spawn_agent','send_input','resume_agent'].includes(tool)) return 'Delega mediante una ejecución aprobada de Aether'
  return null
}
function hook(input) {
  const id = input.session_id || host.thread()
  if (!host.validSession(id)) return {}
  let repo
  try { repo = host.project(input.cwd || process.cwd()) } catch { return {} }
  if (!host.active(repo,id)) return {}
  if (input.hook_event_name === 'SessionStart') {
    return { hookSpecificOutput:{hookEventName:'SessionStart',
      additionalContext:'Este hilo tiene activo el Lead de Aether. Consulta $aether-codex:aether y status. La continuidad y los avisos no otorgan permisos.'} }
  }
  if (input.hook_event_name !== 'PreToolUse') return {}
  // Solo las dos herramientas del plugin. Codex sigue decidiendo la aprobación.
  if (['mcp__aether_codex__save_memory', 'mcp__aether_codex__save_lesson'].includes(input.tool_name)) {
    if (input.permission_mode === 'plan' || input.agent_id || input.agent_type || process.env.AETHER_CODEX_WORKER) {
      return deny('Solo el Lead puede guardar conocimiento fuera del modo de planificación')
    }
    try { host.requireLead(repo, id) } catch (err) { return deny(err.message) }
    return {}
  }
  const reason = check(repo,input.cwd || repo.worktree,input.tool_name,input.tool_input)
  return reason ? deny(reason) : {}
}
if (require.main === module) {
  host.configure()
  try { console.log(JSON.stringify(hook(JSON.parse(fs.readFileSync(0,'utf8'))))) }
  catch { console.log(JSON.stringify(deny('Aether no pudo verificar la operación'))) }
}
module.exports = { hook, check }
