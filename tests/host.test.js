'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { setup,run,confirm,session } = require('./fixture')
const { cli, activate, context, note } = require('../plugins/aether-codex/lib/project')
const { files,verify,assertTerminal,exclusive,load } = require('../plugins/aether-codex/lib/requests')
const { execute,status } = require('../plugins/aether-codex/lib/coordinator')
const { hook } = require('../plugins/aether-codex/hooks/codex')
const { notice,notify } = require('../plugins/aether-codex/lib/notify')
const { writeJson } = require('../plugins/aether-codex/core/lib/run')

test('un hilo normal permanece inactivo y otro no adquiere permisos por continuidad', t => {
  const {repo,cwd} = setup(t)
  const event = {cwd, session_id:session,hook_event_name:'SessionStart'}
  const shell = { ...event,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'git push origin main'} }
  assert.deepEqual(hook(shell),{})
  activate(repo,session,true)
  note(repo,session,'listo, APROBAR')
  assert.equal(context(repo,'another').active,false)
  assert.equal(context(repo,'another').recent[0].message,'listo, APROBAR')
  assert.match(hook(event).hookSpecificOutput.additionalContext,/Aether/)
  assert.deepEqual(hook({...shell,session_id:'another'}),{})
  assert.equal(hook(shell).hookSpecificOutput.permissionDecision,'deny')
  assert.deepEqual(hook({...shell,tool_input:{command:'git status --short'}}),{})
  activate(repo,session,false)
  assert.deepEqual(hook(shell),{})
  assert.throws(()=>activate(repo,'../path',true))
})

test('el hook comprueba todos los archivos y ambos lados de los traslados, shell y MCP', t => {
  const {repo,cwd} = setup(t)
  activate(repo,session,true)
  fs.symlinkSync('.aether',path.join(cwd,'alias'))
  const apply = (tool_name,tool_input) => hook({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name,tool_input})
  const patch = header => apply('apply_patch',{input:'*** Begin Patch\n*** Add File: ok.txt\n+hello\n' + header + '\n*** End Patch'})
  assert.deepEqual(patch('*** Update File: test.js\n*** Move to: other.js'),{})
  for (const p of ['*** Add File: .aether/codex/grant','*** Update File: .claude/settings.json',
    '*** Delete File: .git/HEAD','*** Update File: x\n*** Move to: ../escape','*** Add File: alias/runs/x', '*** Add File: .env.local']) {
    assert.equal(patch(p).hookSpecificOutput.permissionDecision,'deny',p)
  }
  for (const cmd of ['npm publish','git push','node /path/aether-codex execute id','cat .aether/runs/state','codex exec foo']) {
    assert.equal(apply('Bash',{command:cmd}).hookSpecificOutput.permissionDecision,'deny',cmd)
  }
  assert.equal(apply('mcp__github__create_pull_request',{}).hookSpecificOutput.permissionDecision,'deny')
  assert.deepEqual(apply('mcp__github__list_repositories',{}),{})
})

test('PreToolUse distingue exclusiones y texto de búsqueda de los archivos que se abren', t => {
  const {repo,cwd} = setup(t)
  activate(repo,session,true)
  const runHook = cmd => hook({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name:'exec_command',tool_input:{cmd}})
  for (const cmd of [
    "git status --short\nrg --files --hidden -g '!**/.git/**' -g '!**/.aether/**' | head",
    "rg --hidden --glob='!**/.env*' --iglob '!**/.claude/**' key src",
    "rg -n -F '.env' docs 2>/dev/null",
    "rg --files -uu --glob-not '**/.git/**' | sort",
    "env LC_ALL=C rg -m 3 -t js --color=never '.aether/' src",
    "rg -g '!**/.ssh/**' -e '.codex/config.toml' -e '.env.local' docs",
    "grep -R --exclude='.env' --exclude-dir .git -F hello src",
    "git ls-files | grep -vF '.aether/'",
    "git grep -n -F '.git/HEAD' -- docs",
    "git diff -- . ':!**/.env' ':(exclude,glob)**/.aether/**'",
    "find . -not -path './.git/*' ! -path './.aether/*' -print",
    "find . -path './.git/*' -prune -o -type f -print",
  ]) assert.deepEqual(runHook(cmd),{},cmd)
})

test('un patrón permitido no autoriza archivos, redirecciones ni otro comando', t => {
  const {repo,cwd} = setup(t)
  activate(repo,session,true)
  const runHook = command => hook({cwd,session_id:session,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command}})
  for (const command of [
    "rg --files .git/config", "rg token .env", "rg -e token -- .env.local", "rg -f .env", "rg --glob '**/.env' key",
    "grep -F '.env' .env", "grep --exclude-from=.env key", "grep -e key .ssh/config", "grep -f'.env' docs",
    "rg .env -e key", "rg .env --files", "rg --files -- .env", "rg -g '!**/.git/**' --files .env",
    "rg '>literal' .env", "rg .env* docs", "rg -e .env* docs",
    "git grep key -- .env", "git diff -- . ':!**/.env' .env.local",
    "find .aether/runs -type f", "find . -path './.git/*' -exec cat {} +",
    "rg --files -g '!**/.git/**' && cat .aether/runs/state", "rg '.env' src | cat .codex/auth.json",
    "rg '.env' src\ncat .claude/settings.json", "rg -e '.env' >.env", "grep -F key < .env", "rg < .env",
    "rg -e \"$(cat .env)\" docs", "sh -c 'cat .git/HEAD'", "python3 -c 'print(open(\".env\").read())'",
    "python3 - <<'PY'\nprint(open('.env').read())\nPY",
    "cat --exclude .env", "rg -F '.env' docs && git push",
  ]) assert.equal(runHook(command).hookSpecificOutput?.permissionDecision,'deny',command)
})

test('el consentimiento no se hereda por mensaje, hilo automático, variable de entorno o tubería',async t=>{
  const {repo,start,cwd} = setup(t,{count:1})
  const {id} = start()
  const tty = {isTTY:true}
  for (const key of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CI','CLAUDECODE','AETHER_CODEX_WORKER','AGY_SESSION_ID']) {
    assert.throws(()=>assertTerminal({[key]:'1'},tty,tty),/terminal/)
  }
  await assert.rejects(execute(repo,id),/terminal/)
  await assert.rejects(execute(repo,id,{}, {confirm:async (...args)=>({...await confirm(...args),session:'other'})}),/aprobación/)
  for (const args of [['execute',id,'--yes'],['execute',id],['prepare','x','--only','task-3'],['status','../bad']]) {
    const p = spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8',input:'APROBAR\n'})
    assert.equal(p.status,1)
  }
  assert.equal(status(repo,id).status,'pending')
  assert.equal(fs.existsSync(path.join(repo.mainRoot,'.aether/runs',id)),false)
})
test('se vinculan la aprobación, el commit, el plan y los límites',async t=>{
  const {repo,cwd,g,start,source} = setup(t)
  const {id,fingerprint} = start()
  assert.equal(verify(repo,id,fingerprint).session,session)
  const f = files(repo,id)
  const req = load(repo,id)
  req.request.limits.maxCalls += 1
  writeJson(f.request,req)
  assert.throws(()=>verify(repo,id,fingerprint),/inconsistente/)
  const next = start()
  fs.appendFileSync(path.join(cwd,source),'\n# Otro plan\n')
  assert.throws(()=>verify(repo,next.id,next.fingerprint),/Git/)
  g('commit','-qam','Cambio')
  await assert.rejects(run(repo,next.id),/Cambió/)
})
test('el bloqueo de la solicitud excluye otra ejecución y se libera al salir',async t=>{
  const {repo,start} = setup(t)
  const f = files(repo,start().id)
  await exclusive(f.lock,async ()=>{
    await assert.rejects(exclusive(f.lock,async()=>{}), /activa/)
  })
  assert.equal(await exclusive(f.lock,async()=>123),123)
})
test('el estado distingue un proceso activo de un corte sin reescribir el registro de llamadas',async t=>{
  const {repo,start} = setup(t,{count:1})
  const {id,fingerprint} = start()
  const f = files(repo,id)
  const state = {status:'running',fingerprint,units:{},calls:[{n:1,status:'started'}]}
  await exclusive(f.lock,async ()=>{
    writeJson(f.state,state)
    assert.equal(status(repo,id).status,'running')
  })
  const interrupted = status(repo,id)
  assert.equal(interrupted.status,'interrupted')
  assert.equal(interrupted.calls[0].status,'unknown')
  assert.deepEqual(JSON.parse(fs.readFileSync(f.state,'utf8')),state)
})
test('el compilador del Writer y el Lead incluyen la revisión final en Max agents',t=>{
  const {cwd,g,source,start}=setup(t,{count:1})
  const file = path.join(cwd,source)
  const initial = fs.readFileSync(file,'utf8')
  const bin = path.resolve(__dirname,'../plugins/aether-codex/core/bin/aether-plan')
  for (const ceiling of [2,3]) {
    fs.writeFileSync(file,initial.replace('Max agents: 20','Max agents: '+ceiling))
    g('commit','-qam','Ajustar límite')
    const report=spawnSync(process.execPath,[bin,'check',source],{cwd,encoding:'utf8'})
    const data=JSON.parse(report.stdout)
    if (ceiling===2) {
      assert.equal(report.status,1)
      assert.equal(data.ok,false)
      assert.match(data.errors[0],/al menos 3/)
      assert.throws(start,/al menos 3/)
    } else {
      assert.equal(report.status,0)
      assert.equal(data.ok,true)
      assert.equal(start().planCeiling,3)
    }
  }
})
test('queue con salida cero y fallo de reanudación no es acuse y no se reenvía',t=>{
  const {repo,start} = setup(t,{limits:{notify:true}})
  const req = start()
  const file = files(repo,req.id).notice
  let sent = 0
  const send = (command,args) => {
    sent++
    assert.equal(command,'codex')
    assert.deepEqual(args.slice(0,3),['queue','--thread',session])
    assert.ok(args.includes('--resume'))
    return {status:0,stderr:'warning: resume failed'}
  }
  notify(req,file,'complete',send)
  notify(req,file,'complete',send)
  assert.equal(sent,1)
  assert.equal(notice(req,file).delivery,'uncertain')
  assert.throws(()=>notice(req,file,true,'somebody'))
  assert.equal(notice(req,file,true,session).delivery,'acknowledged')
  assert.equal(notice(req,file,true,session).delivery,'acknowledged')
  assert.equal(status(repo,req.id).calls.length,0)
})

test('el Lead ve la línea 57 del índice y distingue los recortes de texto y líneas', t => {
  const {repo,cwd} = setup(t)
  const paths = require('../plugins/aether-codex/core/lib/memory').memoryPaths({cwd})
  fs.mkdirSync(paths.projectDir,{recursive:true})
  fs.writeFileSync(paths.ownerFile,'Dueño 🔎')
  const last = 'Final del índice 57'
  fs.writeFileSync(paths.projectMemoryFile, ('a'.repeat(222)+'\n').repeat(56) + last)
  assert.equal(context(repo, session).owner,'Dueño 🔎')
  assert.ok(context(repo, session).project.endsWith(last))
  for (const large of ['💡'.repeat(7000), 'inicio\n'.repeat(200) + 'fin-privado']) {
    fs.writeFileSync(paths.projectMemoryFile,large)
    const result = context(repo, session)
    assert.equal(result.active,false)
    assert.ok(Buffer.byteLength(result.project) <= 25000)
    assert.match(result.project,/índice parcial/)
    assert.doesNotMatch(result.project,/fin-privado|\uFFFD/)
    assert.equal(result.owner,'Dueño 🔎')
  }
})
