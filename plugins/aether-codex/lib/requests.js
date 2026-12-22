'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createInterface } = require('node:readline/promises')
const { randomBytes } = require('node:crypto')
const { git, head } = require('../core/lib/git')
const { resolveExamDir, examProblem } = require('../core/lib/exam')
const { parsePlan } = require('../core/lib/plan')
const run = require('../core/lib/run')
const { cli, hash, read, local, plan, validSession, quote } = require('./project')
const { irreversibleClasses } = require('../core/lib/guard')
const { protectedName } = require('./edits')

const slug = /^\d{3}-[A-Za-z0-9][A-Za-z0-9._-]*$/
const digest = data => hash(JSON.stringify(data))
function number(value, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Límite inválido. Se admite de 1 a ' + max)
  return value
}
function options(input = {}) {
  const { provider = 'codex', model = null, jobs = 2, maxCalls = 30, minutes = 60, notify = false } = input
  if (!['codex','claude'].includes(provider) || typeof notify !== 'boolean') throw new Error('Parámetros inválidos')
  if (model !== null && (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(model))) throw new Error('Modelo inválido')
  return { provider, model, jobs: number(jobs, 32), maxCalls: number(maxCalls, 500), minutes: number(minutes, 1440), notify }
}
function files(repo, id) {
  run.assertRunId(id)
  const dir = local(repo.dir, 'runs/' + id)
  const paths = { dir }
  for (const name of ['request','state','pause','lock','notice']) paths[name] = local(dir, name + '.json')
  return paths
}
function inspectExam(repo, feature) {
  const dir = feature && resolveExamDir(repo.mainRoot, 'specs/' + feature)
  if (!dir) return null
  const entries = fs.readdirSync(dir, { recursive: true }).sort().flatMap(rel => {
    const file = local(dir, rel)
    const stat = fs.statSync(file)
    if (stat.isDirectory()) return []
    if (!stat.isFile()) throw new Error('Archivo de examen no válido')
    return [[rel, hash(fs.readFileSync(file))]]
  })
  const exam = run.readJson(path.join(dir, 'exam.json'))
  if (examProblem(exam, dir)) throw new Error('El examen almacenado no es válido')
  return { dir, fingerprint: digest(entries), commands: exam.tests.map(t => t.command) }
}
function designRecord(repo,feature) {
  if (!slug.test(feature)) throw new Error('Identificador de diseño incorrecto')
  return local(repo.dir,'designs/'+feature+'.json')
}
function checkDesign(repo,feature,exam) {
  if (!feature) return
  const file = designRecord(repo,feature)
  if (!fs.existsSync(file)) return
  const record = run.readJson(file)
  if (record.status !== 'approved' || !exam || record.examHash !== exam.fingerprint) {
    throw new Error('No hay un examen vigente para la última revisión. Completa el diseño de ' + feature)
  }
  for (const name of ['intent','spec','plan','tasks']) {
    const doc = local(repo.worktree,'specs/' + feature + '/' + name + '.md')
    if (!fs.existsSync(doc) || hash(read(doc)) !== record.documents[name]?.sha256) {
      throw new Error('El documento ' + name + ' cambió desde la revisión. Revisa el diseño y su examen')
    }
  }
}
function assertCommand(command, cwd) {
  if (!command || irreversibleClasses(command,cwd).length) throw new Error('El comando de prueba falta o incluye una acción protegida')
}
function tracked(cwd, rel, base) {
  const content = fs.readFileSync(local(cwd,rel))
  const bytes = git(['show', base + ':' + rel], cwd, { raw:true, allowFail:true })
  if (bytes.status || !content.equals(bytes.bytes)) throw new Error('Guarda en Git antes de preparar la ejecución. Archivo ' + rel)
}
function snapshot(repo, config) {
  const { worktree: cwd } = repo
  const { id, kind, source, session, feature } = config
  run.assertRunId(id)
  if (!validSession(session)) throw new Error('Identificador de sesión inválido')
  const limits = options(config.limits)
  if (limits.notify && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(session)) throw new Error('El aviso necesita el UUID de un hilo Codex')
  const file = local(cwd,source)
  if (protectedName.test(source) || !fs.statSync(file).isFile() || fs.statSync(file).size > 1024 ** 2) throw new Error('Se requiere un documento local de hasta 1 MiB')
  const input = read(file)
  if (!input.trim()) throw new Error('El documento está vacío')
  if (git(['rev-parse','--verify','HEAD^{commit}'],cwd,{allowFail:true}).status) throw new Error('El proyecto necesita un primer commit')
  const base = head(cwd)
  if (git(['ls-files','--','.aether'],cwd).stdout) throw new Error('El estado privado no debe estar versionado')
  const request = { version: 1, id, session, repo: repo.mainRoot, cwd, base, kind, source, sha256: hash(input), limits }
  if (kind === 'design') {
    if (!slug.test(feature) || limits.provider !== 'codex') throw new Error('El diseño usa Codex y un identificador como 001-demo')
    request.feature = feature
    request.documents = {}
    for (const name of ['intent','spec','plan','tasks']) {
      const doc = local(cwd, 'specs/' + feature + '/' + name + '.md')
      if (fs.existsSync(doc) && (!fs.statSync(doc).isFile() || fs.statSync(doc).nlink > 1)) throw new Error('Documento enlazado')
      request.documents[name] = fs.existsSync(doc) ? hash(read(doc)) : null
    }
  } else if (kind === 'swarm') {
    if (git(['status','--porcelain','--untracked-files=normal','--','.',':(exclude,top).aether'],cwd).stdout) throw new Error('Guarda el plan y los cambios pendientes en Git antes de ejecutar')
    tracked(cwd,source,base)
    const { execution, spec } = parsePlan(input)
    if (spec) {
      const rel = path.relative(cwd,path.resolve(path.dirname(file),spec))
      if (protectedName.test(rel)) throw new Error('Spec fuera de alcance')
      tracked(cwd,rel,base)
    }
    const report = plan(cwd,'check',file)
    if (!report.tasks || !Number.isSafeInteger(execution.maxAgents) || execution.maxAgents < 1) throw new Error('El plan necesita tareas y agentes')
    request.limits.maxCalls = Math.min(request.limits.maxCalls,execution.maxAgents)
    request.planCeiling = execution.maxAgents
    request.test = execution.testCommand
    assertCommand(request.test, cwd)
    request.waves = report.waves
    request.feature = source.match(/^specs\/(\d{3}-[A-Za-z0-9][A-Za-z0-9._-]*)\/tasks\.md$/)?.[1] || null
  } else throw new Error('Tipo de solicitud desconocido')
  const exam = inspectExam(repo,request.feature)
  request.examHash = exam?.fingerprint || null
  if (kind === 'swarm') {
    checkDesign(repo,request.feature,exam)
    for (const command of exam?.commands || []) assertCommand(command,cwd)
  }
  return { request, fingerprint: digest(request) }
}
function prepare(repo, config) {
  const id = run.newRunId()
  const { request, fingerprint } = snapshot(repo, { ...config, id, session: config.session || 'terminal' })
  const f = files(repo,id)
  fs.mkdirSync(path.dirname(f.dir), {recursive:true})
  fs.mkdirSync(f.dir, {mode:0o700})
  run.writeJson(f.request, { request, fingerprint })
  return { ...request, fingerprint, status:'pending', terminal: 'cd ' + quote(repo.worktree) + ' && node ' + quote(cli) + ' execute ' + id }
}
function load(repo,id) {
  const file = files(repo,id).request
  const record = run.readJson(file)
  if (!record.request || record.request.id !== id || record.request.repo !== repo.mainRoot ||
    digest(record.request) !== record.fingerprint) throw new Error('Solicitud inconsistente')
  return record
}
function verify(repo,id,expected) {
  const record = load(repo,id)
  const fresh = snapshot(repo,record.request)
  if (expected !== record.fingerprint || fresh.fingerprint !== expected) throw new Error('Cambió el plan, el examen, la sesión o la base. Prepara una nueva solicitud')
  return fresh.request
}
function assertTerminal(env = process.env, stdin = process.stdin, stdout = process.stdout) {
  if (!stdin.isTTY || !stdout.isTTY || env.CI || env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CLAUDE_CODE_SESSION_ID ||
    env.CLAUDECODE || env.AGY_SESSION_ID || env.AETHER_CODEX_WORKER) {
    throw new Error('El dueño debe ejecutar este comando en una terminal interactiva independiente del agente')
  }
}
async function authorize(repo, record, state, limits) {
  assertTerminal()
  const { request: req, fingerprint } = record
  verify(repo, req.id, fingerprint)
  const exam = inspectExam(repo, req.feature)
  const scope = digest({ fingerprint,limits,calls:state.calls.length })
  const challenge = 'APROBAR ' + scope.slice(0,10) + '-' + randomBytes(3).toString('hex')
  const rl = createInterface({input:process.stdin,output:process.stdout})
  try {
    console.log('Comprueba el documento, la base, los comandos y los límites antes de autorizar.')
    console.log(JSON.stringify({ ...record, previousCalls: state.calls.length,
      unknownCalls:state.calls.filter(c=>c.status==='started').map(c=>c.n),branch: state.branch, authorizedLimits:limits },null,2))
    console.log(read(local(req.cwd,req.source)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'�'))
    if (req.kind === 'swarm') {
      console.log('Las pruebas usan Bubblewrap. Git y los ejecutores usan tu cuenta. Trabaja solo en proyectos de confianza.')
      if (exam) console.log('Examen local que se ejecutará al cierre', JSON.stringify(exam,null,2))
      if (req.limits.provider === 'claude') console.log('Los implementadores podrán enviar contexto a Claude. Si falta o se agota la cuota, continuarán en Codex.')
    } else console.log('Codex puede escribir el diseño en specs/ y reemplazar su examen local. La implementación requiere aprobación separada.')
    if (req.limits.notify) console.log('El aviso intentará reanudar el hilo de Codex y puede usar cuota.')
    const answer = await rl.question('Escribe ' + challenge + ' para esta ejecución o pulsa Intro para cancelar.\n> ')
    if (answer !== challenge) throw new Error('Sin aprobación. Solicitud pendiente')
    verify(repo, req.id, fingerprint)
    return { fingerprint, scope, limits, session: req.session, time: Date.now(), kind:'interactive-terminal' }
  } finally { rl.close() }
}

// Una ejecución guarda "running" solo después de adquirir el bloqueo. Si el
// sistema ya lo liberó sin que se registrara un cierre, la ejecución se cortó.
function lockReleased(filename) {
  let fd
  try {
    fd = fs.openSync(filename,'r')
    return spawnSync('flock',['--nonblock','3'],{stdio:['ignore','ignore','ignore',fd]}).status === 0
  } catch { return false }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}

// El núcleo libera el bloqueo al cerrar el último descriptor, también tras una interrupción.
async function exclusive(filename, fn) {
  const fd = fs.openSync(filename, 'a', 0o600)
  try {
    const r = spawnSync('flock', ['--nonblock','3'], {stdio:['ignore','ignore','ignore',fd]})
    if (r.error) throw r.error
    if (r.status) throw new Error('Hay otra ejecución activa para esta solicitud')
    return await fn()
  } finally { fs.closeSync(fd) }
}
module.exports = { prepare, load, verify, authorize, assertTerminal, files, exclusive, inspectExam, options, designRecord, lockReleased }
