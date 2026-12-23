'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { git, head, currentBranch } = require('../core/lib/git')
const run = require('../core/lib/run')
const work = require('../core/lib/worktrees')
const { gateCommand } = require('../core/lib/wt-gate')
const { recordBaseline } = require('../core/lib/plan-compile')
const { runExam } = require('../core/lib/exam')
const ladder = require('../core/lib/ladder')
const { IMPLEMENTER_SCHEMA, SUPERVISOR_SCHEMA, REVIEW_SCHEMA } = require('../core/lib/lane-schemas')
const { local, read, plan, hash } = require('./project')
const { inspectExam } = require('./requests')
const { failure } = require('./executors')

const steps = {
  rungs: ['medium','high','xhigh'].map(step => ({ step, effort:step, model:'default' })),
  supervisorFloor: 2, repeatBlocked: 2
}
const stop = message => { throw failure('BLOCKED',message) }
const requireSafe = (test, message) => { if (!test) stop(message) }
const serious = review => review.findings.filter(f => f.severity !== 'minor')
const clip = text => String(text || '').slice(-4000)
const lines = (...parts) => parts.join('\n\n')
const clean = cwd => !git(['status','--porcelain'],cwd).stdout
const foreignTests = gate => gate.pass === false && Array.isArray(gate.findings) &&
  gate.findings.length > 0 && gate.findings.every(item => item?.own === false)
const timeout = ctx => ({ timeoutMs: Math.min(600000,ctx.remaining()) })

function checkIntegration(ctx) {
  const { state } = ctx
  const folder = state.integration
  requireSafe(work.isWorktreeRoot(folder) && currentBranch(folder) === state.branch && clean(folder),
    'El worktree de integración cambió o tiene archivos pendientes')
  requireSafe(head(folder) === state.tip, 'La rama de integración avanzó fuera del coordinador')
}

function compile(ctx) {
  const { req, repo, state } = ctx
  const cwd = req.cwd
  const folder = local(repo.mainRoot,'.aether/codex/integration/' + req.id)
  const dir = local(repo.mainRoot,'.aether/runs/' + req.id)
  const branch = 'aether-codex/' + req.id
  if (!state.integration) {
    requireSafe(!fs.existsSync(dir) && !fs.existsSync(folder),'El identificador ya existe en otro flujo')
    state.integration = folder
    state.branch = branch
    state.tip = req.base
    ctx.save()
  }
  requireSafe(state.integration === folder && state.branch === branch, 'Destino de integración inesperado')
  if (!fs.existsSync(folder) && !state.graphHash) {
    fs.mkdirSync(path.dirname(folder),{recursive:true})
    git(['worktree','add','-q','-b',branch,folder,req.base],cwd)
  }
  const graphFile = path.join(dir,'graph.json')
  if (!state.graphHash) {
    checkIntegration(ctx)
    trackedPlan(ctx)
    requireSafe(!fs.existsSync(graphFile),'La compilación anterior quedó sin verificar. Prepara otra solicitud')
    const graph = plan(folder,'compile',path.join(folder,req.source),'--run',req.id,'--no-lanes','--no-baseline')
    state.graphHash = hash(read(graphFile))
    state.briefs = Object.fromEntries(Object.entries(graph.tasks).map(([id,t]) => [id,hash(read(t.brief))]))
    ctx.save()
  }
  requireSafe(hash(read(graphFile)) === state.graphHash,'El grafo cambió')
  const graph = work.loadGraph(repo.mainRoot,req.id)
  requireSafe(graph.integration.worktree === folder && graph.integration.firstBase === req.base &&
    graph.integration.branch === branch && graph.testCommand === req.test &&
    JSON.stringify(graph.waves) === JSON.stringify(req.waves), 'El grafo no corresponde al plan aprobado')
  ctx.graph = graph
  for (const [id,t] of Object.entries(graph.tasks)) {
    run.assertTaskId(id)
    requireSafe(hash(read(t.brief)) === state.briefs[id],'La ficha de la unidad cambió')
    state.units[id] ||= { phase:'open', level:ladder.newState(steps), decisions:[] }
  }
  const baselineFile = path.join(dir,'baseline.json')
  if (!state.baselineHash) {
    const baseline = recordBaseline(folder,req.test,timeout(ctx))
    if (baseline.timedOut || (baseline.exitCode !== 0 && !baseline.signatures.length)) {
      stop('Las pruebas de la base fallaron sin identificar casos o se agotó el tiempo. Revisa el comando y el entorno')
    }
    run.writeJson(baselineFile,baseline)
    state.baselineHash = hash(read(baselineFile))
    state.baselineFailures = baseline.signatures.length
    ctx.save()
  }
  requireSafe(hash(read(baselineFile)) === state.baselineHash,'Cambió la línea base de pruebas')
}
function trackedPlan({state,req}) {
  requireSafe(hash(read(local(state.integration,req.source))) === req.sha256,'El documento de integración cambió')
}

// Solo una unidad puede estar entre el merge de Git y la escritura de nuestro estado.
function recover(ctx) {
  const { state, req } = ctx
  const folder = state.integration
  for (const [id,unit] of Object.entries(state.units)) {
    if (unit.phase !== 'merging') continue
    const tip = head(folder)
    if (tip === state.tip) {
      unit.phase = 'approved'
      continue
    }
    const parents = git(['show','-s','--format=%P',tip],folder).stdout
    requireSafe(parents === state.tip + ' ' + unit.commit, 'El merge pendiente no corresponde a la unidad aprobada')
    const status = work.unitStatus(folder,req.id,id)
    if (status.unverified) {
      const result = work.settleUnit(folder,req.id,id,timeout(ctx))
      requireSafe(result.settled,'No se pudo verificar el merge interrumpido')
    }
    requireSafe(work.mergedUnits(folder,req.id).includes(id),'Git no acredita la integración de ' + id)
    unit.phase = 'merged'
    unit.merge = tip
    state.tip = tip
    ctx.save()
  }
  checkIntegration(ctx)
  const merged = work.mergedUnits(folder,req.id)
  for (const [id,unit] of Object.entries(state.units)) {
    requireSafe((unit.phase === 'merged') === merged.includes(id),'Estado y Git discrepan en ' + id)
  }
}
function decide(ctx, id, input, reason) {
  const unit = ctx.state.units[id]
  const result = ladder.judge(unit.level,input,steps)
  requireSafe(result.accepted,result.error)
  unit.decisions.push({ step:unit.level.step, verdict:input.kind, reason:clip(reason), next:result.next.kind })
  unit.level = result.state
  unit.guidance = clip(reason)
  unit.phase = result.next.kind === 'done' ? 'approved' : result.next.kind === 'rise' ? 'open' : 'blocked'
  ctx.save()
  if (unit.phase === 'blocked') stop(id + ' agotó los reintentos. ' + unit.guidance)
}
function judgeUnit(ctx, id, answer) {
  const defects = serious(answer)
  const note = [answer.ruling,answer.guidance, ...answer.findings.map(f => [f.file,f.title,f.evidence].join(' '))].join('\n')
  if (answer.verdict === 'block') stop(id + ' requiere una decisión. ' + (answer.question || note))
  if (answer.verdict === 'approve' && defects.length === 0) return decide(ctx,id,{kind:'approve'},note)
  const findings = answer.findings.map(f => ({ file:f.file || id, what:f.title || f.evidence || 'Revisar el cambio' }))
  if (!findings.length) findings.push({file:id,what:note.trim() || 'Falta verificación'})
  decide(ctx,id,{kind:'fix',findings},note)
}
async function implement(ctx,id) {
  const { state, graph, req } = ctx
  const unit = state.units[id]
  const task = graph.tasks[id]
  const folder = state.integration
  requireSafe(task.dependsOn.every(dep => state.units[dep]?.phase === 'merged'), 'Hay dependencias sin incorporar')
  if (['merged','approved'].includes(unit.phase)) return
  requireSafe(unit.phase !== 'blocked', 'El plan necesita correcciones para ' + id)
  const cwd = run.unitWorktree(ctx.repo.mainRoot,req.id,id)
  const branch = run.unitBranch(req.id,id)
  const brief = read(task.brief)
  while (unit.phase !== 'approved') {
    ctx.remaining()
    if (unit.phase === 'open') {
      if (fs.existsSync(cwd)) requireSafe(clean(cwd) && currentBranch(cwd) === branch && (!unit.commit || head(cwd) === unit.commit),
        'Hay cambios externos en la unidad ' + id)
      const assigned = work.ensure(folder,req.id,id)
      requireSafe(!assigned.conflict && assigned.path === cwd && currentBranch(cwd) === branch, 'No se pudo preparar ' + id)
      const report = await ctx.invoke({ role:'implementer', id, cwd, task, effort:unit.level.step, schema:IMPLEMENTER_SCHEMA,
        store:result => {
          if (['DONE','DONE_WITH_CONCERNS'].includes(result.status)) {
            unit.phase = 'proposed'
            unit.summary = clip(result.summary + '\n' + result.concerns)
          }
        },
        prompt:lines(brief,'Implement just this unit including its tests. Supply a complete set of edits.',
          unit.guidance ? 'Correct the previous attempt using the existing files.\n' + unit.guidance : '') })
      if (['BLOCKED','NEEDS_CONTEXT'].includes(report.status)) {
        const why = clip(report.question || report.summary)
        unit.level = ladder.judge(unit.level,{kind:'attempt',status:'BLOCKED',reason:why},steps).state
        if (unit.level.status === 'blocked') unit.phase = 'blocked'
        ctx.save()
        stop(id + ' ' + report.status + ' ' + why)
      }
    }
    if (unit.phase === 'proposed') {
      requireSafe(currentBranch(cwd) === branch,'La unidad cambió de rama')
      const saved = work.salvageUnit(folder,req.id,id)
      requireSafe(!saved.left?.length && clean(cwd),'Quedaron cambios fuera de alcance en ' + id)
      unit.commit = head(cwd)
      unit.phase = 'gate'
      ctx.save()
    }
    requireSafe(clean(cwd) && currentBranch(cwd) === branch && head(cwd) === unit.commit, 'Cambió la unidad ' + id)
    if (unit.phase === 'gate') {
      let gate = gateCommand(folder,req.id,id,timeout(ctx))
      if (!gate.timedOut && foreignTests(gate)) {
        gate = gateCommand(folder,req.id,id,timeout(ctx))
        if (!gate.timedOut && foreignTests(gate)) stop(id + ' tiene pruebas externas que fallaron dos veces. Revisa si hay una regresión.')
      }
      if (gate.timedOut) throw failure('TIMEOUT','Las pruebas de ' + id + ' quedaron incompletas')
      if (!gate.pass) {
        const findings = gate.findings.map(f => ({file:f.file || id, what:f.what || 'Pruebas fallidas'}))
        decide(ctx,id,{kind:'fix',findings},lines(JSON.stringify(findings),gate.tests))
        continue
      }
      unit.tests = clip(gate.tests)
      unit.phase = 'review'
      ctx.save()
    }
    requireSafe(unit.phase === 'review','Fase imprevista en ' + id)
    const effort = task.review === 'high' ? ladder.supervisorOf(steps,unit.level.step).effort : 'xhigh'
    const diff = read(work.diffPackage(folder,req.id,id).path)
    const verdict = unit.verdict || await ctx.invoke({ role:'supervisor', id, cwd, effort, schema:SUPERVISOR_SCHEMA,
      store:result => { unit.verdict = result },
      prompt:lines('Independently verify the diff against this task. Reject defects with file and evidence. Check tests and omitted requirements.',
        brief,unit.summary,unit.tests,diff) })
    delete unit.verdict
    judgeUnit(ctx,id,verdict)
  }
}

function integrate(ctx,id) {
  const { req,state } = ctx
  const unit = state.units[id]
  if (unit.phase === 'merged') return
  checkIntegration(ctx)
  const folder = state.integration
  const status = work.unitStatus(folder,req.id,id)
  requireSafe(unit.phase === 'approved' && status.head === unit.commit && !status.merged,'Falta una aprobación válida para ' + id)
  const opts = timeout(ctx)
  unit.phase = 'merging'
  ctx.save()
  const result = work.merge(folder,req.id,id,opts)
  if (!result.merged) {
    unit.phase = 'approved'
    if (result.reason === 'tests' && result.reverted && !result.timedOut) {
      unit.level = { ...unit.level, status:'open' }
      decide(ctx,id,{kind:'fix',findings:[{file:id,what:'Falla al combinar las unidades'}]},clip(result.output))
      return
    }
    stop('No se integró ' + id + ' (' + result.reason + '). ' + clip(result.detail))
  }
  ctx.afterMerge?.(id)
  state.tip = result.commit
  unit.merge = result.commit
  unit.phase = 'merged'
  ctx.save()
}

async function finish(ctx) {
  const { state, req } = ctx
  checkIntegration(ctx)
  trackedPlan(ctx)
  const folder = state.integration
  requireSafe(Object.values(state.units).every(u => u.phase === 'merged'),'Faltan unidades por integrar')
  const diff = work.finalPackage(folder,req.id)
  requireSafe(diff.base === req.base && diff.head === state.tip,'El diff final no abarca la ejecución completa')
  if (!state.review) {
    await ctx.invoke({ role:'reviewer', cwd:folder, effort:'xhigh', schema:REVIEW_SCHEMA,
      store:review => { state.review = {head:diff.head, base:diff.base, ...review} },
      prompt:lines('Review the complete integrated change against all units and the specification. Check cross-unit correctness and test gaps.',
        read(path.join(folder,req.source)),read(diff.path)) })
  }
  checkIntegration(ctx)
  requireSafe(state.review.head === state.tip && state.review.base === req.base,'Cambió el conjunto revisado')
  const bad = state.review.verdict === 'not-ready' || serious(state.review).length > 0
  if (req.examHash && !state.exam && !bad) {
    ctx.remaining()
    requireSafe(inspectExam(ctx.repo,req.feature)?.fingerprint === req.examHash, 'Cambió el examen después de la aprobación')
    const {ok,passed,failed,flaky} = runExam(folder,'specs/' + req.feature,{ref:state.tip,timeoutSeconds:Math.max(1, Math.min(120,Math.floor(ctx.remaining()/1000)))})
    state.exam = { ok, passed, failed, flaky }
    ctx.save()
  }
  state.status = bad || state.review.verdict !== 'ready' || state.exam?.ok === false ? 'needs-review' : 'complete'
  ctx.save()
}
async function swarm(ctx) {
  compile(ctx)
  recover(ctx)
  for (const wave of ctx.graph.waves) {
    const width = ctx.req.limits.jobs
    for (let i=0; i<wave.length; i+=width) {
      const group = wave.slice(i,i+width)
      // Esperar también a las hermanas cuando falla una tarea. No escribir después de liberar el bloqueo.
      const results = await Promise.allSettled(group.map(id => implement(ctx,id)))
      const failed = results.find(r => r.status === 'rejected')
      if (failed) throw failed.reason
      for (const id of group) {
        while (ctx.state.units[id].phase !== 'merged') {
          integrate(ctx,id)
          if (ctx.state.units[id].phase === 'open') await implement(ctx,id)
        }
      }
    }
  }
  return finish(ctx)
}

module.exports = { swarm }
