'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setup,run,answer,session } = require('./fixture')
const { prepare,files } = require('../plugins/aether-codex/lib/requests')
const { readJson,writeJson } = require('../plugins/aether-codex/core/lib/run')

test('del diseño al commit final, con dos consentimientos y el examen fuera de Git',async t=>{
  const {repo,g,cwd} = setup(t,{count:1,extra:{'idea.md':'Quiero que la demo escriba ok.'}})
  const req = prepare(repo,{kind:'design',feature:'002-demo',session,source:'idea.md'})
  const feature = 'specs/002-demo/'
  const tasks = ['# Tareas','**Spec:** [spec.md](spec.md)','','## Aether Execution','- Test command: node check.js',
    '- Max agents: 8','','### Task 1: Añadir part1.txt','','**Aether:**','- Area: demo','- Owns: part1.txt',
    '- Depends on: none','- Serves: R1','','**Acceptance:** el archivo contiene ok.',''].join('\n')
  const create = (name,body) => ({op:'create',path:name,before:'',after:body})
  const result = await run(repo,req.id,job=>{
    const basic = {assumptions:[],questions:[],disagreements:[]}
    switch (job.role) {
      case 'writer':
        if (job.schema.properties.clarify) return {...basic,clarify:[],proposals:[],edits:[
          create(feature+'spec.md','# Demo\n\n## Criteria\n\n- C1: La demo escribe ok.\n\n## Requirements\n\n- R1: part1.txt contiene ok. Serves: C1\n')]}
        return {...basic,complexity:'',edits:[create(feature+'plan.md','# Plan\n\nPart1 contiene ok. Serves: C1\n'),create(feature+'tasks.md',tasks)]}
      case 'judge': return {verdict:'approve',findings:[],openQuestions:[]}
      case 'examiner':
        assert.ok(!fs.existsSync(path.join(job.cwd,feature,'tasks.md')))
        return {tests:1,edits:[
          create('.aether/exam/exam.json',JSON.stringify({ tests:[{id:'privado421',criterion:'C1',command:'sh .aether/exam/a.sh',files:['a.sh']}],notes:''})),
          create('.aether/exam/a.sh','grep -q ok part1.txt\n')]}
      default: assert.fail('Rol inesperado')
    }
  })
  assert.equal(result.status,'approved',JSON.stringify(result))
  assert.equal(result.design.exam.status,'stored')
  assert.equal(result.calls.length,5)
  assert.deepEqual(result.calls.map(call=>call.role),['writer','judge','writer','judge','examiner'])
  assert.ok(!fs.existsSync(path.join(cwd,'.aether/exam')))
  assert.equal(g('rev-list','--count','HEAD'),'1')
  const config = {kind:'swarm',source:feature+'tasks.md',session}
  assert.throws(()=>prepare(repo,config),/Git/)
  g('add',feature)
  g('commit','-qm','Revisado')
  const swarm = prepare(repo,config)
  assert.notEqual(swarm.id,req.id)
  assert.equal(swarm.limits.maxCalls,8)
  assert.equal(swarm.status,'pending')
  const final = await run(repo,swarm.id,job=>{
    assert.doesNotMatch(job.prompt,/privado421/)
    return answer(job)
  })
  assert.equal(final.status,'complete',final.reason)
  assert.deepEqual(final.exam,{ok:true,passed:1,failed:0,flaky:0})
  assert.doesNotMatch(g('ls-tree','-r',final.branch),/\.aether\/exam/)
  fs.appendFileSync(path.join(cwd,feature,'plan.md'),'\nCambio no revisado\n')
  g('commit','-qam','Cambio posterior')
  assert.throws(()=>prepare(repo,config),/cambió desde la revisión/)
})

test('se puede aprobar un presupuesto mayor sin repetir las llamadas anteriores',async t=>{
  const {repo,start} = setup(t,{count:1,limits:{maxCalls:1}})
  const {id} = start()
  assert.equal((await run(repo,id)).status,'paused')
  await assert.rejects(run(repo,id,answer,{resume:true,maxCalls:21}),/Max agents/)
  const result = await run(repo,id,answer,{resume:true,maxCalls:4})
  assert.equal(result.status,'complete',result.reason)
  assert.equal(result.calls.length,3)
  assert.equal(readJson(files(repo,id).state).receipts.length,2)
})

test('una llamada de estado desconocido requiere una decisión y conserva su reserva',async t=>{
  const {repo,start} = setup(t,{count:1})
  const {id} = start()
  await run(repo,id,()=>{throw new Error('Corte')})
  const f = files(repo,id)
  const state = readJson(f.state)
  state.calls.at(-1).status = 'started'
  writeJson(f.state,state)
  await assert.rejects(run(repo,id,answer,{resume:true}),/retry-unknown/)
  const end = await run(repo,id,answer,{resume:true,retryUnknown:true})
  assert.equal(end.status,'complete',end.reason)
  assert.equal(end.calls.length,4)
  assert.equal(end.calls[0].status,'unknown')
})

test('una rama cambiada por fuera detiene la recuperación antes de gastar más',async t=>{
  const {repo,start} = setup(t,{count:1,limits:{maxCalls:2}})
  const {id} = start()
  const first = await run(repo,id)
  const {git} = require('../plugins/aether-codex/core/lib/git')
  git(['commit','--allow-empty','-qm','Externo'],first.path)
  const result = await run(repo,id,answer,{resume:true,maxCalls:4})
  assert.equal(result.status,'blocked')
  assert.match(result.reason,/avanzó/)
  assert.equal(result.calls.length,2)
})
