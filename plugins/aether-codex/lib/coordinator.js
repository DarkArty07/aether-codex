'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { read, local, thread } = require('./project')
const run = require('../core/lib/run')
const { notify, notice } = require('./notify')
const { files, load, authorize, verify, exclusive, options, inspectExam, designRecord, lockReleased } = require('./requests')
const { executeRole, unavailable, failure } = require('./executors')
const { design } = require('./design')
const { swarm } = require('./swarm')

const closed = state => ['complete','needs-review','approved','failed','clarify','dispute'].includes(state.status)

function readState(file,record) {
  if (!fs.existsSync(file)) return { status:'pending', fingerprint:record.fingerprint, units:{}, calls:[], receipts:[], elapsedMs:0 }
  const state = run.readJson(file)
  if (state.fingerprint !== record.fingerprint) throw new Error('La solicitud ya no coincide con la ejecución')
  return state
}
function status(repo,id,ack = false) {
  const record = load(repo,id)
  const f = files(repo,id)
  let state = readState(f.state,record)
  const { request:req } = record
  if (state.status === 'running' && lockReleased(f.lock)) {
    state = readState(f.state,record)
    if (state.status === 'running') {
      state.status = 'interrupted'
      state.reason = req.kind === 'design' ? 'Diseño interrumpido. Prepara otra solicitud con los borradores existentes.'
        : 'Ejecución interrumpida. Revisa las llamadas sin confirmar antes de reanudar.'
      for (const call of state.calls) if (call.status === 'started') call.status = 'unknown'
    }
  }
  const delivery = notice(req,f.notice,ack,thread())
  const units = Object.fromEntries(Object.entries(state.units).map(([key,unit]) =>
    [key,{phase:unit.phase,merge:unit.merge,step:unit.level.step,decisions:unit.decisions}]))
  const usage = { input:0,output:0,cached:0,cacheWrite:0,unreported:0 }
  for (const call of state.calls) {
    if (!call.usage) usage.unreported++
    else for (const key of ['input','output','cached','cacheWrite']) usage[key] += call.usage[key] || 0
  }
  return { id,kind:req.kind,session:req.session,status:state.status,reason:state.reason, branch:state.branch,
    path:state.integration,head:state.tip,baselineFailures:state.baselineFailures,units,calls:state.calls,
    limits:state.limits || req.limits,usage,elapsedMs:state.elapsedMs,review:state.review,exam:state.exam,design:state.design,delivery }
}
function list(repo) {
  const dir = local(repo.dir,'runs')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(run.isRunId).sort().reverse().map(id => {
    const {kind,session,status:phase,branch} = status(repo,id)
    return {id,kind,session,status:phase,branch}
  })
}
function pause(repo,id) {
  const f = files(repo,id)
  const state = readState(f.state,load(repo,id))
  if (state.status !== 'running' || lockReleased(f.lock)) throw new Error('Esta ejecución no está en curso')
  run.writeJson(f.pause,{requested:Date.now()})
  return { id, pauseRequested:true }
}

function runtime(repo,req,state,f,hooks) {
  let last = performance.now()
  const tick = () => {
    const now = performance.now()
    state.elapsedMs += Math.floor(now-last)
    last = now
    return Math.floor(state.limits.minutes*60000 - state.elapsedMs)
  }
  const save = () => {
    tick()
    run.writeJson(f.state,state)
  }
  const remaining = () => {
    const left = tick()
    if (fs.existsSync(f.pause)) throw failure('PAUSED','Pausa solicitada')
    if (left <= 0) throw failure('BUDGET','Se agotó el tiempo autorizado')
    return left
  }
  const invoke = async job => {
    let provider = job.role === 'implementer' && !state.claudeUnavailable ? req.limits.provider : 'codex'
    for (;;) {
      const timeoutMs = Math.min(900000,remaining())
      if (state.calls.length >= state.limits.maxCalls) throw failure('BUDGET','Se agotó el número autorizado de llamadas')
      const call = { n:state.calls.length+1, task:job.id, role:job.role, provider, effort:job.effort || 'high',
        model:provider === 'codex' ? req.limits.model : null, start:Date.now(), status:'started' }
      state.calls.push(call)
      save()
      try {
        const result = await executeRole({ ...job, feature:req.feature, provider, model:call.model, timeoutMs,
          recordUsage:usage => { call.usage = usage || null } }, hooks.send)
        call.status = 'returned'
        call.end = Date.now()
        job.store?.(result)
        save()
        return result
      } catch (err) {
        call.status = err.code || 'error'
        call.end = Date.now()
        const fallback = provider === 'claude' && unavailable(err)
        if (fallback) state.claudeUnavailable = true
        save()
        if (!fallback) throw err
        provider = 'codex'
      }
    }
  }
  return { req, repo, state, invoke, save, remaining, afterMerge:hooks.afterMerge }
}

async function execute(repo,id,{ resume = false, retryUnknown = false, maxCalls, minutes } = {},hooks = {}) {
  const f = files(repo,id)
  return exclusive(f.lock,async () => {
    const record = load(repo,id)
    const { request:req } = record
    const state = readState(f.state,record)
    if (closed(state)) return status(repo,id)
    if ((state.status !== 'pending') !== resume) throw new Error(resume ? 'Usa execute para iniciar' : 'Usa resume para el trabajo interrumpido')
    if (req.kind === 'design' && resume) throw new Error('El diseño conserva los borradores. Prepara otra solicitud con la misma tarjeta')
    const unfinished = state.calls.filter(c => c.status === 'started')
    if (unfinished.length && !retryUnknown) throw new Error('Hay llamadas sin resultado confirmado. Revisa status y usa resume con --retry-unknown para permitir repetirlas')
    verify(repo,id,record.fingerprint)
    const prior = state.limits || req.limits
    const limits = options({...prior,maxCalls:maxCalls ?? prior.maxCalls, minutes:minutes ?? prior.minutes})
    if (limits.maxCalls > req.planCeiling) throw new Error('El nuevo límite supera Max agents del plan')
    const receipt = await (hooks.confirm || authorize)(repo, record, state, limits)
    if (receipt?.fingerprint !== record.fingerprint || receipt.session !== req.session) throw new Error('No hay aprobación para este plan e hilo')
    verify(repo,id,record.fingerprint)
    state.receipts.push(receipt)
    state.limits = limits
    run.ensureExcluded(repo.gitCommonDir)
    for (const call of unfinished) call.status = 'unknown'
    if (resume) fs.rmSync(f.pause,{force:true})
    state.status = 'running'
    delete state.reason
    const ctx = runtime(repo,req,state,f,hooks)
    ctx.save()
    try {
      if (req.kind === 'design') {
        const lock = local(repo.dir,'design-' + req.feature + '.lock')
        await exclusive(lock,async () => {
          const file = designRecord(repo,req.feature)
          run.writeJson(file,{id,status:'running'})
          state.design = await design({ cwd:req.cwd, feature:req.feature,
            intent:read(path.join(req.cwd,req.source)), invoke:ctx.invoke })
          state.status = state.design.status
          if (state.status === 'approved' && state.design.exam?.status !== 'stored') state.status = 'needs-review'
          run.writeJson(file,{ id,status:state.status,documents:state.design.documents,
            examHash:state.status === 'approved' ? inspectExam(repo,req.feature)?.fingerprint : null })
        })
      } else await swarm(ctx)
    } catch (err) {
      state.status = ['QUOTA','TIMEOUT','PAUSED','BUDGET','UNAVAILABLE'].includes(err.code) ? 'paused' : 'blocked'
      state.reason = String(err.message).slice(0,2000)
    } finally { ctx.save() }
    if (closed(state)) notify(req,f.notice,state.status,hooks.queue)
    return status(repo,id)
  })
}
module.exports = { execute, list, status, pause }
