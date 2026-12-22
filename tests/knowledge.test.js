'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const {setup,session} = require('./fixture')
const host = require('../plugins/aether-codex/lib/project')
const {memoryPaths} = require('../plugins/aether-codex/core/lib/memory')
const {readLessons,lessonsPath} = require('../plugins/aether-codex/core/lib/lessons')
const {save,lookup} = require('../plugins/aether-codex/lib/knowledge')
const {hook} = require('../plugins/aether-codex/hooks/codex')

const memo = {target:'project',text:'El almacén de control es Violeta.'}
const lesson = {rule:'Confirma la referencia antes de comprar.',scope:['src/items.js']}
function active(t) {
  const data=setup(t)
  host.activate(data.repo, session, true)
  const paths=memoryPaths({cwd:data.cwd})
  return {...data,paths,file:lessonsPath(data.cwd)}
}
function request(cwd, tool='save_memory', data=memo, change={}) {
  const turn = {thread_id:session,thread_source:'user',sandbox_mode:'workspace-write',workspaces:{[cwd]:{}},...change}
  return {jsonrpc:'2.0', id:5, method:'tools/call',params:{name:tool,arguments:data,
    _meta:{threadId:session,plugin_id:'aether-codex@aether-local','x-codex-turn-metadata':turn}}}
}
function dispatch(cwd, requests, vars={}) {
  const input = requests.map(r=>JSON.stringify(r)).join('\n')+'\n'
  const p = spawnSync(path.resolve(__dirname,'../aeth-codex'),['--knowledge-server'],
    {cwd, input,encoding:'utf8',env:{...process.env,...vars}})
  assert.equal(p.status,0,p.stderr)
  return p.stdout.trim().split('\n').map(JSON.parse)
}

test('el servidor anuncia dos escrituras acotadas y permanece inactivo en una conversación normal', t=>{
  const {cwd}=setup(t)
  const [hello,list,blocked]=dispatch(cwd,[{id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},
    {method:'notifications/initialized'},{id:2,method:'tools/list'},request(cwd)])
  assert.equal(hello.result.serverInfo.version,require('../package.json').version)
  assert.deepEqual(list.result.tools.map(tool=>tool.name),['save_memory','save_lesson'])
  assert.ok(list.result.tools.every(tool=>!tool.annotations.readOnlyHint && !tool.inputSchema.additionalProperties))
  assert.equal(blocked.result.isError,true)
  assert.equal(fs.existsSync(memoryPaths({cwd}).projectMemoryFile),false)
})

test('un hilo de usuario activo escribe memoria y lecciones por MCP sin dar permiso al resto de herramientas',t=>{
  const {cwd,repo,file}=active(t)
  const [a,b]=dispatch(cwd,[request(cwd),request(cwd,'save_lesson',lesson)])
  for(const response of [a,b]) {
    assert.equal(JSON.parse(response.result.content[0].text).saved,true)
    assert.ok(!JSON.stringify(response).includes('Violeta'))
  }
  assert.ok(host.context(repo,session).project.includes(memo.text))
  assert.equal(readLessons(cwd)[0].harness,'codex')
  assert.equal(file,path.join(cwd,'.agents/lessons.jsonl'))
  const event={hook_event_name:'PreToolUse',cwd,session_id:session,tool_name:'mcp__aether_codex__save_memory'}
  assert.deepEqual(hook(event),{})
  assert.deepEqual(hook({...event,tool_name:'mcp__aether_codex__save_lesson'}),{})
  for (const diff of [{permission_mode:'plan'},{agent_id:'other'},{tool_name:'mcp__other__save_memory'},
    {tool_name:'mcp__aether_codex__delete_memory'},{tool_name:'Bash',tool_input:{command:'aeth-codex --knowledge-server'}},
    {tool_name:'Write',tool_input:{file_path:file}}]) {
    assert.equal(hook({...event,...diff}).hookSpecificOutput.permissionDecision,'deny')
  }
})

test('rechaza otro proyecto, datos de sesión inventados en los argumentos, trabajadores y modo lectura',t=>{
  const {repo,cwd,paths}=active(t)
  const changes=[{thread_id:'other'},{thread_source:'subagent'},{sandbox_mode:'read-only'},{workspaces:{}},{workspaces:{'/tmp':{}}}]
  const noMeta=request(cwd); delete noMeta.params._meta
  const wrongPlugin=request(cwd);wrongPlugin.params._meta.plugin_id='other'
  const rows=dispatch(cwd,[...changes.map(v=>request(cwd,'save_memory',memo,v)),noMeta,wrongPlugin,
    request(cwd,'save_memory',{...memo,thread:session}),request(cwd,'delete',memo)])
  for(const row of rows) assert.equal(row.result.isError,true)
  assert.equal(dispatch(cwd,[request(cwd)],{AETHER_CODEX_WORKER:'1'})[0].result.isError,true)
  host.activate(repo,session,false)
  assert.throws(()=>save(repo,session,'save_memory',memo))
  assert.equal(fs.existsSync(paths.projectMemoryFile),false)
})

test('conserva el índice sin salto final y evita duplicar el dato o aplicarlo a otro propietario',t=>{
  const {repo,paths,cwd}=active(t)
  fs.mkdirSync(paths.projectDir,{recursive:true})
  fs.writeFileSync(paths.projectMemoryFile,'# Existente')
  assert.equal(save(repo,session,'save_memory',memo).created,true)
  assert.equal(save(repo,session,'save_memory',memo).created,false)
  assert.equal(fs.readFileSync(paths.projectMemoryFile,'utf8'),'# Existente\n- '+memo.text+'\n')
  assert.equal(fs.existsSync(paths.ownerFile),false)
  assert.equal(save(repo,session,'save_memory',{target:'owner',text:'Prefiero español'}).visibleAtStartup,true)
  assert.equal(host.context(repo,session).owner,'- Prefiero español')
  assert.ok(!host.context(repo,session).project.includes('español'))
  assert.equal(fs.readFileSync(paths.ownerFile,'utf8'),'- Prefiero español\n')
  const run=spawnSync(process.execPath,[host.cli,'recall','owner','español'],{cwd,encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:session}})
  assert.deepEqual(JSON.parse(run.stdout),['- Prefiero español'])
})

test('la búsqueda recupera una memoria fuera del límite inicial e informa del corte',t=>{
  const {repo,paths}=active(t)
  fs.mkdirSync(paths.projectDir,{recursive:true})
  fs.writeFileSync(paths.projectMemoryFile,'previo\n'.repeat(210))
  assert.equal(save(repo,session,'save_memory',memo).visibleAtStartup,false)
  assert.deepEqual(lookup(repo,session,'project','violeta'),['- '+memo.text])
  assert.match(host.context(repo,session).project,/índice parcial/)
})

test('la memoria sigue al proyecto, la lección al worktree y los reintentos no fabrican hits',t=>{
  const {repo,cwd,g,temp,file}=active(t)
  const other=path.join(temp,'otro')
  g('worktree','add','--detach',other,'HEAD')
  const linked=host.project(other)
  assert.throws(()=>save(linked,session,'save_lesson',lesson))
  save(repo,session,'save_memory',memo)
  assert.equal(host.context(linked,session).project,'- '+memo.text)
  host.activate(linked,'otro-hilo',true)
  assert.equal(save(linked,'otro-hilo','save_lesson',lesson).hits,1)
  assert.equal(save(linked,'otro-hilo','save_lesson',lesson).hits,1)
  assert.equal(fs.existsSync(file),false)
  assert.deepEqual(readLessons(cwd),[])
  assert.deepEqual(lookup(linked,'otro-hilo','lessons','src/otro.js'),[])
  assert.equal(lookup(linked,'otro-hilo','lessons','src/items.js')[0].rule,lesson.rule)
  host.activate(linked,'tercero',true)
  assert.equal(save(linked,'tercero','save_lesson',lesson).hits,2)
  assert.equal(readLessons(other).length,1)
})

test('rechaza enlaces, alcances inseguros y registros dañados sin perder los datos previos',t=>{
  const {repo,paths,cwd,temp,file}=active(t)
  const dest=path.join(temp,'ajeno')
  fs.writeFileSync(dest,'no cambiar')
  fs.mkdirSync(paths.projectDir,{recursive:true})
  fs.symlinkSync(dest,paths.projectMemoryFile)
  assert.throws(()=>save(repo,session,'save_memory',memo))
  fs.linkSync(dest,paths.ownerFile)
  assert.throws(()=>save(repo,session,'save_memory',{...memo,target:'owner'}))
  const agents=path.join(cwd,'.agents')
  fs.symlinkSync(temp,agents)
  assert.throws(()=>save(repo,session,'save_lesson',lesson))
  fs.unlinkSync(agents)
  fs.mkdirSync(agents)
  fs.writeFileSync(file,'{"sin":')
  assert.throws(()=>save(repo,session,'save_lesson',lesson),/ilegibles/)
  assert.equal(fs.readFileSync(file,'utf8'),'{"sin":')
  assert.equal(fs.readFileSync(dest,'utf8'),'no cambiar')
  for(const scope of [['/tmp/x'],['../x'],['src/../x'],[],['.'],[''],['C:/etc'],['.//'],['*\n']]){
    assert.throws(()=>save(repo,session,'save_lesson',{...lesson,scope}))
  }
})

test('no guarda texto multilínea, secretos habituales, destinos libres ni parámetros adicionales',t=>{
  const {repo,paths,file}=active(t)
  for(const text of ['','a\nb','a'.repeat(1201),'password=hunter2','Bearer abcdefghijklmnop','token = DEMO']) {
    assert.throws(()=>save(repo,session,'save_memory',{...memo,text}))
    assert.throws(()=>save(repo,session,'save_lesson',{...lesson,rule:text}))
  }
  for(const args of [{...memo,target:'./otro'},{...memo,path:'sonda'},null]) assert.throws(()=>save(repo,session,'save_memory',args))
  assert.equal(fs.existsSync(paths.projectMemoryFile),false)
  assert.equal(fs.existsSync(file),false)
})
