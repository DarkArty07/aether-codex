'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { setup,answer,run } = require('./fixture')
const { executeRole,parseResponse,command } = require('../plugins/aether-codex/lib/executors')
const { workerCommand,runTest } = require('../plugins/aether-codex/lib/sandbox')
const { applyEdits } = require('../plugins/aether-codex/lib/edits')
const { REVIEW_SCHEMA } = require('../plugins/aether-codex/core/lib/lane-schemas')
const { examDir } = require('../plugins/aether-codex/core/lib/exam')

test('el proceso externo recibe prompt por stdin, no puede leer el examen y no recibe el hilo del Lead', async t => {
  const {cwd,temp} = setup(t)
  const secret = path.join(process.env.AETHER_SHARED_DIR,'exams','hidden')
  fs.mkdirSync(path.dirname(secret),{recursive:true})
  fs.writeFileSync(secret,'secret')
  const [bin,...args] = workerCommand(['test','!','-e',secret])
  assert.equal(spawnSync(bin,args).status,0)
  const [wrapper,...attempt] = workerCommand(['touch',path.join(cwd,'forbidden')],cwd)
  assert.notEqual(spawnSync(wrapper,attempt).status,0)
  assert.equal(fs.existsSync(path.join(cwd,'forbidden')),false)
  process.env.PATH = temp+':'+process.env.PATH
  process.env.CODEX_THREAD_ID = 'private'
  const expected = answer({role:'reviewer'})
  const fake = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs")',
    'const text = fs.readFileSync(0,"utf8")',
    'if (!text.includes("revisa") || process.env.CODEX_THREAD_ID || fs.existsSync(' + JSON.stringify(secret) + ')) process.exit(2)',
    'if (!process.argv.includes("--strict-mcp-config") || !process.argv.includes("--no-session-persistence")) process.exit(3)',
    'console.log(JSON.stringify({subtype:"success",structured_output:'+JSON.stringify(expected)+',usage:{output_tokens:3}}))'
  ].join('\n')
  fs.writeFileSync(path.join(temp,'claude'),fake,{mode:0o755})
  const result = await executeRole({cwd,provider:'claude',role:'reviewer',prompt:'revisa',schema:REVIEW_SCHEMA,timeoutMs:6000})
  assert.deepEqual(result,expected)
  const flags = command({cwd,provider:'codex'},'schema.json')
  assert.ok(flags.includes('read-only') && flags.includes('--no-subagents') && flags.includes('--ephemeral'))
})
test('el ejecutor puede abrir una pseudoterminal sin escribir en la copia de trabajo',t=>{
  const {cwd} = setup(t)
  const [exe,...args] = workerCommand(['node','-e',[
    "const fs=require('node:fs')",
    "const fd=fs.openSync('/dev/ptmx','r+')",
    "fs.closeSync(fd)",
    "process.stdout.write(fs.readFileSync('check.js','utf8').slice(0,5))"
  ].join(';')],cwd)
  const result=spawnSync(exe,args,{cwd,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout,'const')
})
test('un veredicto sin acceso a la terminal por fallo del entorno queda bloqueado',()=>{
  const stream = [
    {type:'item.completed',item:{type:'command_execution',exit_code:-1,aggregated_output:'Failed to create unified exec process: Permission denied (os error 13)'}},
    {type:'item.completed',item:{type:'agent_message',text:'{"verdict":"approve"}'}},
    {type:'turn.completed'}
  ].map(e=>JSON.stringify(e)).join('\n')
  assert.throws(()=>parseResponse('codex',stream,0),{code:'SANDBOX'})
})
test('las pruebas no ven perfiles personales y escriben en una capa descartable',t=>{
  const {cwd,temp} = setup(t)
  const priv = path.join(temp,'privado')
  fs.writeFileSync(priv,'x')
  const test = runTest('test ! -e "' + priv + '" && test -z "$API_KEY" && echo otro > check.js && touch nuevo.txt',
    {cwd,env:{API_KEY:'no'},timeout:3000,encoding:'utf8'})
  assert.equal(test.status,0,test.stderr)
  assert.equal(fs.existsSync(path.join(cwd,'nuevo.txt')),false)
  assert.ok(fs.readFileSync(path.join(cwd,'check.js'),'utf8').includes('node:fs'))
})
test('se exigen eventos de finalización y respuestas de rol con forma válida',async t=>{
  const {cwd} = setup(t)
  const line = JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}})
  assert.throws(()=>parseResponse('codex',line,0),{code:'PROVIDER'})
  for (const [provider,data] of [['codex','{"type":"turn.failed","error":{"message":"usage_limit_reached"}}'],
    ['claude','{"is_error":true,"result":"You’ve hit your session limit"}']]) {
    assert.throws(()=>parseResponse(provider,data,1),{code:'QUOTA'})
  }
  for (const bad of [{},{...answer({role:'reviewer'}),unknown:true}]) {
    await assert.rejects(executeRole({cwd,role:'reviewer',schema:REVIEW_SCHEMA},async()=>({answer:bad})),{code:'FORMAT'})
  }
})
test('ninguna escritura atraviesa symlinks, directorios ascendentes, archivos protegidos o texto ambiguo',t=>{
  const {cwd} = setup(t)
  fs.symlinkSync('check.js',path.join(cwd,'symlink'))
  fs.writeFileSync(path.join(cwd,'dup'),'xx')
  const job = {role:'implementer',cwd,task:{owns:['**']}}
  for (const rel of ['../outer','.git/config','.codex/config.toml','.agents/skills/name/SKILL.md','symlink','/etc/passwd','.env']) {
    assert.throws(()=>applyEdits(job,[{op:'create',path:rel,before:'',after:'x'}]),{code:'POLICY'})
  }
  assert.throws(()=>applyEdits(job,[{op:'replace',path:'dup',before:'x',after:'y'}]),/ambigua/)
})
test('el examen real corre contra el commit integrado sin filtrar las pruebas privadas',async t=>{
  const {repo,start} = setup(t,{count:1})
  const dir = examDir(process.env.AETHER_SHARED_DIR,repo.mainRoot,'specs/001-demo')
  fs.mkdirSync(dir,{recursive:true})
  const exam = {tests:[{id:'hidden809',criterion:'C1',command:'sh .aether/exam/c1.sh',files:['c1.sh']}],notes:''}
  fs.writeFileSync(path.join(dir,'exam.json'),JSON.stringify(exam))
  fs.writeFileSync(path.join(dir,'c1.sh'),'grep -q ok part1.txt\n')
  const {id} = start()
  const result = await run(repo,id,job=>{
    assert.doesNotMatch(job.prompt,/hidden809|c1\.sh/)
    return answer(job)
  })
  assert.equal(result.status,'complete',result.reason)
  assert.equal(result.exam.passed,1)
  assert.doesNotMatch(JSON.stringify(result),/hidden809|c1\.sh/)
})
