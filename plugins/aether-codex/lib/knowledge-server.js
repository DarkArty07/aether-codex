'use strict'

// MCP local por stdio. Al descubrir herramientas no se lee ni crea estado del proyecto.
const { createInterface } = require('node:readline')
const path = require('node:path')
const string = { type:'string', minLength:1, maxLength:1200 }
function tool(name, description, properties) {
  return { name, description,
    inputSchema:{type:'object', properties, required:Object.keys(properties),additionalProperties:false},
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false} }
}
const tools = [
  tool('save_memory','Solo para el Lead de Aether activo. Añade un recuerdo del proyecto, o una preferencia global si el dueño lo pide expresamente. Sin secretos ni permisos.',
    {target:{type:'string',enum:['project','owner']},text:string}),
  tool('save_lesson','Solo para el Lead de Aether activo. Registra una regla verificada en .agents/lessons.jsonl para las rutas indicadas, compartida con Claude y AGY.',
    {rule:string,scope:{type:'array',minItems:1,maxItems:20,items:{type:'string',minLength:1,maxLength:300}}}),
]

function call({name,arguments:args,_meta:meta} = {}) {
  const host = require('./project')
  const turn = meta?.['x-codex-turn-metadata']
  // Codex aporta hilo y proyecto fuera del argumento que puede escribir el modelo.
  if (meta?.plugin_id !== 'aether-codex@aether-local' || !host.validSession(meta.threadId) ||
      turn?.thread_id !== meta.threadId || turn.thread_source !== 'user' ||
      !['workspace-write','danger-full-access'].includes(turn.sandbox_mode) || process.env.AETHER_CODEX_WORKER) {
    throw new Error('Se requiere un turno de usuario de Codex con permiso de escritura')
  }
  host.configure()
  const repo = host.project()
  if (!Object.keys(turn.workspaces || {}).some(dir => path.isAbsolute(dir) &&
      (dir === repo.worktree || (dir === process.cwd() && dir.startsWith(repo.worktree + path.sep))))) {
    throw new Error('El proyecto del turno no coincide con el del servidor de Aether')
  }
  return require('./knowledge').save(repo,meta.threadId,name,args)
}

function respond(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null
  const {id,method,params} = request
  if (id === undefined) return null
  const result = value => ({jsonrpc:'2.0',id,result:value})
  switch (method) {
    case 'initialize': return result({protocolVersion:params?.protocolVersion || '2025-06-18',
      capabilities:{tools:{}},serverInfo:{name:'aether_codex',version:require('../.codex-plugin/plugin.json').version}})
    case 'ping': return result({})
    case 'tools/list': return result({tools})
    case 'tools/call': {
      try {
        const saved = call(params)
        return result({content:[{type:'text',text:JSON.stringify(saved)}]})
      } catch (err) {
        return result({isError:true,content:[{type:'text',text:err.code ? 'No se pudo guardar el conocimiento ('+err.code+')' : err.message}]})
      }
    }
    default: return {jsonrpc:'2.0',id,error:{code:-32601,message:'Método no disponible'}}
  }
}
if (require.main === module) {
  createInterface({input:process.stdin,crlfDelay:Infinity}).on('line', line => {
    try {
      const response = respond(JSON.parse(line))
      if (response) console.log(JSON.stringify(response))
    } catch {
      console.log(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'JSON no válido'}}))
    }
  })
}
module.exports = { respond }
