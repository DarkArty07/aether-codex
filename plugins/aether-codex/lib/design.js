'use strict'

// Diseño revisado de Aether para el anfitrión Codex: de la intención del dueño a una especificación, un plan y unas
// tareas aprobados, con un examen oculto. El código decide el orden, los límites y el cierre; los modelos solo
// escriben, juzgan o examinan a través de `invoke`. El contrato está en docs/design.md.
//
// Cada ronda corre en un worktree desechable, separado del checkout. De ahí solo salen los documentos que esa ronda
// puede escribir, y los documentos viajan en memoria de una ronda a la siguiente: lo que se aprueba es exactamente lo
// que leyó el Judge.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { git, repoPaths } = require('../core/lib/git.js')
const { ensureExcluded, safeRealpath } = require('../core/lib/run.js')
const { local } = require('./project.js')
const { JUDGE_SCHEMA, strictSchema, validate } = require('../core/lib/lane-schemas.js')

const CORE_BIN = path.join(__dirname, '..', 'core', 'bin')
const PROMPTS = path.join(__dirname, '..', 'prompts', 'design')

const SLUG = /^\d{3}-[A-Za-z0-9][A-Za-z0-9._-]*$/
const DOCUMENTS = ['intent', 'spec', 'plan', 'tasks']
// Un documento recibe como máximo tres revisiones y, por tanto, dos correcciones.
const MAX_REVIEWS = 3

const strings = (description) => ({ type: 'array', items: { type: 'string' }, description })

const SPEC_ANSWER = {
  type: 'object',
  required: ['clarify', 'assumptions', 'proposals', 'questions', 'disagreements'],
  properties: {
    clarify: strings('each [NEEDS CLARIFICATION: ...] mark left in spec.md; empty when none remains'),
    assumptions: strings('each reversible default you chose where the intent is silent'),
    proposals: strings('each entry of the Proposals section of spec.md'),
    questions: strings('each open question for the Lead'),
    disagreements: strings('each finding of the Judge you did not apply, with why; empty on a first write'),
  },
}

const PLAN_ANSWER = {
  type: 'object',
  required: ['complexity', 'assumptions', 'questions', 'disagreements'],
  properties: {
    complexity: { type: 'string', description: 'the rows of the Complexity table of plan.md; empty if none' },
    assumptions: strings('each reversible default recorded in plan.md'),
    questions: strings('each open question for the Lead'),
    disagreements: strings('each finding of the Judge you did not apply, with why; empty on a first write'),
  },
}

// La respuesta no describe el examen: las pruebas solo existen en los archivos que guarda aether-exam.
const EXAM_ANSWER = {
  type: 'object',
  required: ['tests'],
  properties: { tests: { type: 'integer', description: 'how many tests .aether/exam/exam.json lists' } },
}

// Un final anticipado del diseño, con el resultado que devuelve design().
class End extends Error {
  constructor(result) {
    super(result.status)
    this.result = result
  }
}

const fail = (step, reason) => {
  throw new End({ status: 'failed', step, reason })
}
const messageOf = (err) => (err && err.message ? err.message : String(err))
const digest = (text) => crypto.createHash('sha256').update(text).digest('hex')
const bullets = (items) => (items.length === 0 ? ['- none'] : items.map((item) => `- ${item}`))
const lines = (...parts) => parts.flat().join('\n')

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

// --- entrada -----------------------------------------------------------------------------------

function open({ cwd, intent, feature, invoke }) {
  if (typeof invoke !== 'function') fail('validation', 'invoke debe ser una función')
  if (typeof feature !== 'string' || !SLUG.test(feature)) fail('validation', 'feature debe ser un nombre como 001-demo')
  if (typeof intent !== 'string' || intent.trim() === '') fail('validation', 'intent debe ser un texto no vacío')
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('validation', 'cwd debe ser una ruta absoluta')
  let repo
  try {
    repo = repoPaths(cwd)
  } catch (err) {
    fail('validation', `cwd no es un repositorio Git: ${messageOf(err)}`)
  }
  const root = safeRealpath(cwd)
  if (safeRealpath(repo.worktree) !== root) fail('validation', `cwd debe ser la raíz del repositorio: ${repo.worktree}`)
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}'], root, { allowFail: true })
  if (head.status !== 0) fail('validation', 'el repositorio necesita al menos un commit: cada ronda parte de él')

  const ctx = {
    cwd: root,
    slug: feature,
    feature: `specs/${feature}`,
    invoke,
    base: head.stdout,
    workspaces: local(repo.mainRoot, '.aether/worktrees/design'),
    // El texto de cada documento tal como está en el checkout, o null si no existe.
    docs: {},
    // Los documentos de los que responde esta ejecución.
    own: new Set(['intent']),
    verdicts: [],
    questions: [],
    check: null,
  }
  for (const name of DOCUMENTS) ctx.docs[name] = readText(fileOf(ctx, root, name))
  // La tarjeta es del Lead: se crea si falta y nunca se reemplaza.
  if (ctx.docs.intent !== null && ctx.docs.intent.trimEnd() !== intent.trimEnd()) {
    fail('validation', `${ctx.feature}/intent.md ya existe y no coincide con intent; actualiza la tarjeta o pasa su contenido`)
  }
  ensureExcluded(repo.gitCommonDir)
  sweep(ctx)
  if (ctx.docs.intent === null) publish(ctx, { intent: `${intent.trimEnd()}\n` })
  return ctx
}

function fileOf(ctx, root, name) {
  const file = local(root, ctx.feature + '/' + name + '.md')
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) fail('checkout','Documento de diseño enlazado o irregular')
  return file
}

// Lleva documentos al checkout. Si alguien cambió uno mientras tanto, no se sobrescribe ninguno.
function publish(ctx, written) {
  const names = Object.keys(written)
  for (const name of names) {
    if (readText(fileOf(ctx, ctx.cwd, name)) !== ctx.docs[name]) {
      fail('checkout', `${ctx.feature}/${name}.md cambió en el checkout durante el diseño; no se sobrescribió`)
    }
  }
  fs.mkdirSync(path.join(ctx.cwd, ctx.feature), { recursive: true })
  for (const name of names) {
    fs.writeFileSync(fileOf(ctx, ctx.cwd, name), written[name])
    ctx.docs[name] = written[name]
    ctx.own.add(name)
  }
}

// --- espacios de trabajo -------------------------------------------------------------------------

function removeWorkspace(ctx, dir) {
  if (git(['worktree', 'remove', '--force', dir], ctx.cwd, { allowFail: true }).status === 0) return
  if (fs.existsSync(dir)) fail('workspace', 'No se pudo retirar la copia de diseño ' + dir)
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

// Quita los espacios que dejó un proceso interrumpido: uno del Examiner podría contener pruebas.
function sweep(ctx) {
  if (!fs.existsSync(ctx.workspaces)) return
  for (const name of fs.readdirSync(ctx.workspaces)) {
    const owner = /-(\d+)-[0-9a-f]{8}$/.exec(name)
    if (owner && !alive(Number(owner[1]))) removeWorkspace(ctx, path.join(ctx.workspaces, name))
  }
}

// Ejecuta fn en un worktree nuevo del commit base. De los documentos del diseño contiene solo los que se nombran:
// los demás se quitan aunque estén en el commit.
async function inWorkspace(ctx, names, fn) {
  const dir = path.join(ctx.workspaces, `${ctx.slug}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  fs.mkdirSync(ctx.workspaces, { recursive: true })
  try {
    git(['worktree', 'add', '-q', '--detach', dir, ctx.base], ctx.cwd)
    fs.mkdirSync(local(dir, ctx.feature), { recursive: true })
    for (const name of DOCUMENTS) {
      const file = fileOf(ctx, dir, name)
      fs.rmSync(file, { force: true })
      if (names.includes(name) && ctx.docs[name] !== null) fs.writeFileSync(file, ctx.docs[name])
    }
    return await fn(dir)
  } finally {
    removeWorkspace(ctx, dir)
  }
}

// Los documentos que dejó una ronda: { written } o { problem }.
function harvest(ctx, dir, names) {
  const written = {}
  for (const name of names) {
    const relative = `${ctx.feature}/${name}.md`
    let file
    try { file = fileOf(ctx, dir, name) } catch { return { problem: `${relative} must be a regular file, not a link.` } }
    if (!fs.existsSync(file)) return { problem: `${relative} was not written.` }
    // Un enlace podría traer al checkout un archivo de otro lugar.
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(dir), relative) || !fs.statSync(file).isFile()) {
      return { problem: `${relative} must be a regular file, not a link.` }
    }
    written[name] = fs.readFileSync(file, 'utf8')
    if (written[name].trim() === '') return { problem: `${relative} is empty.` }
  }
  return { written }
}

// Ejecuta una herramienta del núcleo y devuelve el JSON que imprime, también cuando sale con error.
function runCore(step, bin, args, cwd) {
  const r = spawnSync(process.execPath, [path.join(CORE_BIN, bin), ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  try {
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
    if (out !== null && typeof out === 'object') return out
  } catch {
    // Sin JSON no hay respuesta de la herramienta: se informa abajo.
  }
  return fail(step, `${bin} ${args[0]} no respondió: ${messageOf(r.error ?? (r.stderr || `salida ${r.status}`)).slice(0, 500)}`)
}

// --- rondas --------------------------------------------------------------------------------------

const promptOf = (name, ...message) => lines(fs.readFileSync(path.join(PROMPTS, `${name}.md`), 'utf8').trimEnd(), '', '# This round', '', ...message)

// Una ronda de un rol. Una llamada que falla se repite una vez y un resultado que no sirve se devuelve una vez con su
// problema, siempre en el mismo espacio, para no perder el trabajo parcial. Son tres llamadas como máximo. `accept`
// devuelve el problema del resultado, o null.
async function round(ctx, { role, step, cwd, prompt, schema, readOnly, accept }) {
  let callRetries = 1
  let resultRetries = 1
  let text = prompt
  for (;;) {
    let answer
    try {
      answer = await ctx.invoke({ role, prompt: text, cwd, schema: strictSchema(schema), readOnly })
    } catch (err) {
      if (err?.retryable === false || callRetries === 0) fail(step, `la llamada falló: ${messageOf(err)}`)
      callRetries -= 1
      text = lines(prompt, '', 'An earlier try of this same round was cut off. If it left partial work in the files you write, review it and finish it.')
      continue
    }
    const problem = validate(schema, answer) ?? (await accept(answer))
    if (problem === null) return answer
    if (resultRetries === 0) fail(step, `el resultado no sirvió después de corregirlo: ${problem}`)
    resultRetries -= 1
    text = lines(prompt, '', 'Your earlier try of this same round was not accepted. Its files are still in place. Fix this:', problem)
  }
}

// Una ronda del Writer sobre `names`. Todo lo demás que cambie en su espacio se descarta.
async function write(ctx, { step, prompt, names, inputs, schema, revision, check = async () => null }) {
  return inWorkspace(ctx, inputs, async (dir) => {
    let written
    const answer = await round(ctx, {
      role: 'writer',
      step,
      cwd: dir,
      prompt,
      schema,
      readOnly: false,
      accept: async (given) => {
        const harvested = harvest(ctx, dir, names)
        if (harvested.problem) return harvested.problem
        const same = names.every((name) => harvested.written[name] === ctx.docs[name])
        if (revision && same && given.disagreements.length === 0) return 'The document did not change, and no disagreement explains why.'
        written = harvested.written
        return check(written)
      },
    })
    publish(ctx, written)
    for (const question of answer.questions) if (!ctx.questions.includes(question)) ctx.questions.push(question)
    return answer
  })
}

// Las preguntas que la especificación deja abiertas: las que declara el Writer y las marcas del texto. Una marca entre
// acentos graves es una cita, no una pregunta.
function clarifications(answer, spec) {
  const MARK = /\[NEEDS CLARIFICATION:?\s*([^\]]*)\]/g
  const plain = spec.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').replace(/`[^`\n]*`/g, '')
  const found = [...plain.matchAll(MARK)].map((match) => match[1].trim() || match[0])
  const declared = answer.clarify.map((item) => item.replace(MARK, '$1'))
  return [...new Set([...declared, ...found].map((item) => item.trim()))].filter((item) => item !== '')
}

async function writeSpec(ctx, message, revision = false) {
  const answer = await write(ctx, {
    step: 'spec-writer',
    prompt: promptOf('writer-spec', ...message),
    names: ['spec'],
    inputs: ['intent', 'spec'],
    schema: SPEC_ANSWER,
    revision,
  })
  const questions = clarifications(answer, ctx.docs.spec)
  if (questions.length > 0) throw new End({ status: 'clarify', questions })
  return answer
}

async function writePlan(ctx, message, revision = false) {
  const tasks = `${ctx.feature}/tasks.md`
  return write(ctx, {
    step: 'plan-writer',
    prompt: promptOf('writer-plan', ...message, '', `Check command: node '${path.join(CORE_BIN, 'aether-plan')}' check ${tasks}`),
    names: ['plan', 'tasks'],
    inputs: DOCUMENTS,
    schema: PLAN_ANSWER,
    revision,
    // Se comprueba en un espacio limpio: lo que el Writer haya cambiado en el suyo no influye.
    check: async (written) => {
      const out = await inWorkspace({ ...ctx, docs: { ...ctx.docs, ...written } }, DOCUMENTS, (dir) => runCore('plan-check', 'aether-plan', ['check', tasks], dir))
      if (out.ok !== true) return lines('aether-plan check failed with these errors:', bullets([].concat(out.errors ?? [])))
      ctx.check = JSON.stringify(out)
      return null
    },
  })
}

// --- revisiones ----------------------------------------------------------------------------------

const formatFindings = (findings) => findings.map((f, i) => `${i + 1}. [${f.severity}] [${f.type}] ${f.title} — ${f.evidence} — ${f.fix}`)
const blocks = (finding) => finding.severity !== 'minor'

const pathsOf = (ctx, doc) => (doc === 'plan' ? [`${ctx.feature}/plan.md`, `${ctx.feature}/tasks.md`] : [`${ctx.feature}/spec.md`])

function judgeMessage(ctx, doc, earlier) {
  const against = doc === 'plan' ? `the approved spec ${ctx.feature}/spec.md and the owner's intent card` : "the owner's intent card"
  const message = [`Review ${pathsOf(ctx, doc).join(' and ')} against ${against} ${ctx.feature}/intent.md.`]
  if (doc === 'plan') message.push('', 'aether-plan check printed:', ctx.check)
  if (earlier) {
    message.push(
      '',
      `This is review ${earlier.round + 1}. The verdict of review ${earlier.round} was ${earlier.verdict}. Its findings:`,
      ...(earlier.findings.length === 0 ? ['- none'] : formatFindings(earlier.findings)),
      'Its open questions:',
      ...bullets(earlier.openQuestions),
      '',
      'The Writer corrected the document. Findings it did not apply, with why:',
      ...bullets(earlier.writer.disagreements),
      'Assumptions it made:',
      ...bullets(earlier.writer.assumptions),
    )
  }
  return message
}

function revisionMessage(ctx, doc, review) {
  return [
    `Revise ${pathsOf(ctx, doc).join(' and ')} after the Judge's review ${review.round}. The owner's intent card is ${ctx.feature}/intent.md.`,
    '',
    'Findings:',
    ...(review.findings.length === 0 ? ['- none'] : formatFindings(review.findings)),
    'Open questions:',
    ...bullets(review.openQuestions),
  ]
}

async function judge(ctx, doc, number, earlier) {
  const names = doc === 'plan' ? DOCUMENTS : ['intent', 'spec']
  const step = `${doc}-judge`
  const answer = await inWorkspace(ctx, names, (dir) =>
    round(ctx, {
      role: 'judge',
      step,
      cwd: dir,
      prompt: promptOf('judge', ...judgeMessage(ctx, doc, earlier)),
      schema: JUDGE_SCHEMA,
      readOnly: true,
      accept: async (given) => {
        if (names.some((name) => readText(fileOf(ctx, dir, name)) !== ctx.docs[name])) fail(step, 'el Judge cambió los documentos que revisaba; su veredicto no vale')
        if (given.verdict !== 'approve' && given.findings.length === 0) return `The verdict is ${given.verdict}, but it has no finding to act on.`
        return null
      },
    }),
  )
  const { findings, openQuestions } = answer
  // Una aprobación con un hallazgo que bloquea se contradice: cuenta como petición de cambios.
  const verdict = answer.verdict === 'approve' && findings.some(blocks) ? 'revise' : answer.verdict
  const review = { document: doc, round: number, verdict, given: answer.verdict, findings, openQuestions }
  ctx.verdicts.push(review)
  return review
}

// Si el Lead puede cerrar por sí mismo una disputa por límite: nada bloquea, y cada hallazgo mayor trae su arreglo.
const mechanicalOf = (findings) => findings.every((f) => f.severity === 'minor' || (f.severity === 'major' && f.fix.trim() !== ''))

// Las revisiones de un documento, con una corrección tras cada una que no lo aprueba. Devuelve la última respuesta del
// Writer, o termina el diseño en disputa.
async function review(ctx, doc, answer, correct) {
  let earlier = null
  for (let number = 1; ; number++) {
    const current = await judge(ctx, doc, number, earlier)
    if (current.verdict === 'approve') return answer
    if (current.verdict === 'reject' || number === MAX_REVIEWS) {
      const kind = current.verdict === 'reject' ? 'reject' : 'limit'
      throw new End({
        status: 'dispute',
        dispute: {
          document: doc,
          kind,
          findings: current.findings,
          openQuestions: current.openQuestions,
          writer: { disagreements: answer.disagreements, assumptions: answer.assumptions },
          mechanical: kind === 'limit' && mechanicalOf(current.findings),
        },
      })
    }
    answer = await correct(ctx, revisionMessage(ctx, doc, current), true)
    earlier = { ...current, writer: answer }
  }
}

// --- examen --------------------------------------------------------------------------------------

// El examen del plan aprobado. Su espacio no tiene tasks.md, y aether-exam lo guarda fuera del repositorio. Un fallo no
// deshace la aprobación, y su motivo no lleva detalles: podrían revelar pruebas a quien lea el resultado.
async function examine(ctx) {
  const { feature } = ctx
  let refused = false
  let stored = null
  try {
    await inWorkspace(ctx, ['intent', 'spec', 'plan'], (dir) =>
      round(ctx, {
        role: 'examiner',
        step: 'examiner',
        cwd: dir,
        prompt: promptOf('examiner', `Write the hidden exam of ${feature}, from the spec ${feature}/spec.md, the owner's intent card ${feature}/intent.md and the plan ${feature}/plan.md.`),
        schema: EXAM_ANSWER,
        readOnly: false,
        accept: async () => {
          const out = runCore('exam-store', 'aether-exam', ['store', feature, '--replace'], dir)
          refused = Boolean(out.error)
          if (refused) return `aether-exam store refused the exam: ${out.error}`
          stored = out.tests
          return null
        },
      }),
    )
  } catch (err) {
    if (stored === null) {
      return refused || err.result?.step === 'exam-store'
        ? { status: 'failed', step: 'exam-store', reason: 'aether-exam no guardó el examen' }
        : { status: 'failed', step: 'examiner', reason: 'el Examiner no terminó el examen' }
    }
  }
  return { status: 'stored', tests: stored }
}

// --- flujo ---------------------------------------------------------------------------------------

async function flow(ctx) {
  const { feature } = ctx
  const draft = (...names) => (names.some((name) => ctx.docs[name] !== null) ? ['An earlier draft is in the folder. Start from it, and change what the inputs no longer support.'] : [])

  const spec = await review(ctx, 'spec', await writeSpec(ctx, [`Write the spec ${feature}/spec.md from the owner's intent card ${feature}/intent.md.`, ...draft('spec')]), writeSpec)
  const plan = await review(
    ctx,
    'plan',
    await writePlan(ctx, [`Write the plan ${feature}/plan.md and the tasks ${feature}/tasks.md from the approved spec ${feature}/spec.md.`, ...draft('plan', 'tasks')]),
    writePlan,
  )
  return { status: 'approved', proposals: spec.proposals, complexity: plan.complexity, exam: await examine(ctx) }
}

async function design(input) {
  let ctx = null
  let outcome
  try {
    ctx = open(input ?? {})
    outcome = await flow(ctx)
  } catch (err) {
    outcome = err instanceof End ? err.result : { status: 'failed', step: 'internal', reason: messageOf(err) }
  }
  if (ctx === null) return outcome
  const documents = {}
  for (const name of DOCUMENTS) {
    if (ctx.own.has(name)) documents[name] = { path: `${ctx.feature}/${name}.md`, sha256: digest(ctx.docs[name]) }
  }
  return { ...outcome, feature: ctx.feature, base: ctx.base, documents, verdicts: ctx.verdicts, writerQuestions: ctx.questions }
}

module.exports = { design }
