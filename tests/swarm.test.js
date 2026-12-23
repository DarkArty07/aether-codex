'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { git } = require('../plugins/aether-codex/core/lib/git')
const { failure } = require('../plugins/aether-codex/lib/executors')
const { pause } = require('../plugins/aether-codex/lib/coordinator')
const { setup,run,answer } = require('./fixture')

test('A y B se solapan, C ve los dos merges y el cierre se recupera sin repetir A', async t => {
  const {repo,start,g,cwd} = setup(t)
  const req = start()
  const events = []
  const folders = new Set()
  let active = 0, peak = 0, reviews = 0
  async function send(job) {
    events.push(job.role + '/' + (job.id || 'all'))
    if (job.role === 'implementer') {
      peak = Math.max(peak, ++active)
      folders.add(job.cwd)
      await new Promise(resolve => setTimeout(resolve,25))
      active--
      if (job.id === 'task-3') for (const rel of ['part1.txt','part2.txt']) assert.equal(fs.readFileSync(path.join(job.cwd,rel),'utf8'),'ok')
    }
    if (job.role === 'reviewer') {
      reviews++
      for (const n of [1,2,3]) assert.ok(job.prompt.includes('part'+n+'.txt'))
    }
    return answer(job)
  }
  const interrupted = await run(repo,req.id,send,{}, {afterMerge:id => { if (id === 'task-1') throw new Error('interrumpido') }})
  assert.equal(interrupted.reason,'interrumpido',JSON.stringify(interrupted))
  assert.equal(interrupted.units['task-1'].phase,'merging')
  assert.equal(interrupted.calls.length,4)
  assert.equal(peak,2)
  assert.equal(folders.size,2)
  const result = await run(repo,req.id,send,{resume:true})
  assert.equal(result.status,'complete',JSON.stringify(result))
  assert.equal(reviews,1)
  assert.equal(events.length,7)
  assert.equal(result.usage.input,70)
  assert.equal(folders.size,3)
  assert.equal(result.review.base,req.base)
  assert.equal(g('rev-list','--count','--merges',result.branch),'3')
  assert.equal(g('branch','--show-current'),'main')
  assert.equal(g('status','--porcelain'),'')
  assert.ok(!fs.existsSync(path.join(cwd,'part1.txt')))
  assert.equal((await run(repo,req.id,send,{resume:true})).status,'complete')
  assert.equal(events.length,7)
  assert.equal(reviews,1)
})

test('una prueba fallida omite al supervisor y una aprobación contradictoria obliga a corregir',async t => {
  const {repo,start} = setup(t,{count:2})
  const actions = []
  let flagged = false
  const result = await run(repo,start().id,job => {
    actions.push([job.id,job.role,job.effort])
    if (job.id === 'task-1' && job.effort === 'medium') return answer(job,'bad')
    const result = answer(job)
    if (job.role === 'supervisor' && job.id === 'task-2' && !flagged) {
      result.findings.push({severity:'critical',title:'Defecto',file:'part2.txt:1', evidence:'error'})
      flagged = true
    }
    return result
  })
  assert.equal(result.status,'complete',JSON.stringify(result))
  for (const id of ['task-1','task-2']) {
    assert.deepEqual(actions.filter(([k,r])=>k===id && r==='implementer').map(a=>a[2]),['medium','high'])
    assert.deepEqual(result.units[id].decisions.map(d=>d.verdict),['fix','approve'])
  }
  assert.equal(actions.filter(([k,r])=>k==='task-1' && r==='supervisor').length,1)
})

for (const code of ['UNAVAILABLE','QUOTA','BLOCKED','POLICY','TIMEOUT']) {
  test('respuesta de Claude y regreso a Codex ante ' + code,async t => {
    const {repo,start} = setup(t,{count:1,limits:{provider:'claude'}})
    const result = await run(repo,start().id,job => {
      if (job.provider === 'codex') return answer(job)
      if (code === 'BLOCKED') return {...answer(job),status:'BLOCKED',question:'Falta un dato'}
      if (code === 'POLICY') {
        const r = answer(job)
        r.edits.push({...r.edits[0],path:'another.txt'})
        return r
      }
      throw failure(code,'simulación')
    })
    if (['QUOTA','UNAVAILABLE'].includes(code)) {
      assert.equal(result.status,'complete',result.reason)
      assert.deepEqual(result.calls.map(c=>c.provider),['claude','codex','codex','codex'])
    } else {
      assert.equal(result.calls.length,1,result.reason)
      assert.equal(result.status,code==='TIMEOUT'?'paused':'blocked')
      assert.equal(git(['rev-list','--count','--merges',result.branch],repo.worktree).stdout,'0')
      assert.equal(fs.existsSync(path.join(repo.mainRoot,'.aether/worktrees',result.id,'task-1','part1.txt')),false)
    }
  })
}

test('pausar antes de la supervisión retoma la comprobación sin pagar otra implementación',async t=>{
  const {repo,start} = setup(t,{count:1})
  const {id} = start()
  const first = await run(repo,id,job => {pause(repo,id); return answer(job)})
  assert.equal(first.status,'paused',first.reason)
  assert.equal(first.calls.length,1)
  const next = await run(repo,id,answer,{resume:true})
  assert.equal(next.status,'complete',next.reason)
  assert.deepEqual(next.calls.map(a=>a.role),['implementer','supervisor','reviewer'])
})

test('el límite se reserva antes de despachar y también cubre la revisión final',async t=>{
  const {repo,start} = setup(t,{count:1,limits:{maxCalls:2}})
  const result = await run(repo,start().id)
  assert.equal(result.status,'paused',result.reason)
  assert.equal(result.calls.length,2)
  assert.equal(result.review,undefined)
})

test('si el corte deja un merge sin verificar se repiten sus pruebas antes de cerrar',async t=>{
  const {repo,start,g} = setup(t,{count:1})
  const {id,base} = start()
  const work = require('../plugins/aether-codex/core/lib/worktrees')
  const interrupted = await run(repo,id,answer,{},{
    afterMerge:task=>{
      work.writeUnverifiedMarker(repo.mainRoot,id,task,g('rev-parse','aether-codex/'+id),base)
      throw new Error('Corte durante la verificación')
    }
  })
  assert.equal(interrupted.calls.length,2)
  assert.equal(work.unitStatus(repo.worktree,id,'task-1').unverified,true)
  const result = await run(repo,id,answer,{resume:true})
  assert.equal(result.status,'complete',result.reason)
  assert.equal(result.calls.length,3)
  assert.equal(work.unitStatus(repo.worktree,id,'task-1').merged,true)
  assert.equal(g('rev-list','--count','--merges',result.branch),'1')
})

test('el veredicto final no puede ocultar hallazgos importantes',async t=>{
  const {repo,start} = setup(t,{count:1})
  const result = await run(repo,start().id,job=>{
    const response = answer(job)
    if (job.role === 'reviewer') response.findings.push({severity:'important',title:'Incompleto',file:'part1.txt:1',evidence:'Caso ausente',fix:'Probar el caso'})
    return response
  })
  assert.equal(result.status,'needs-review',result.reason)
  assert.equal(result.review.verdict,'ready')
  assert.equal(result.review.findings.length,1)
})

test('un fallo repetido fuera del alcance bloquea la unidad y conserva el intento', async t => {
  const body = [
    "if (require('node:fs').existsSync('part1.txt')) {",
    "  console.log('not ok 1 - independent check')",
    "  console.log('  ---')",
    "  console.log('  location: '+process.cwd()+'/external.test.js:1:1')",
    "  console.log('  ...')",
    "  process.exitCode=1",
    "}"
  ].join('\n')
  const { repo, start } = setup(t,{ count:1, extra:{ 'check.js':body, 'external.test.js':'// existing test' } })
  const calls = []
  const result = await run(repo,start().id,job => {
    calls.push(job.role)
    return answer(job)
  })
  assert.equal(result.status,'blocked',JSON.stringify(result))
  assert.match(result.reason,/pruebas externas/)
  assert.deepEqual(calls,['implementer'])
})

test('la ruta TAP de un archivo propio en /work conserva el reintento del implementador', async t => {
  const body = [
    "const fs = require('node:fs')",
    "if (fs.existsSync('part1.txt') && fs.readFileSync('part1.txt','utf8') === 'bad') {",
    "  console.log('not ok 1 - owned check')",
    "  console.log('  ---')",
    "  console.log('  location: '+process.cwd()+'/part1.txt:1:1')",
    "  console.log('  ...')",
    "  process.exitCode=1",
    "}"
  ].join('\n')
  const { repo, start } = setup(t,{ count:1, extra:{ 'check.js':body } })
  let attempts = 0
  const result = await run(repo,start().id,job => {
    if (job.role === 'implementer' && ++attempts === 1) return answer(job, 'bad')
    return answer(job)
  })
  assert.equal(result.status,'complete',JSON.stringify(result))
  assert.equal(attempts,2)
})
