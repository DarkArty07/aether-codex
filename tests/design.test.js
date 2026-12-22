'use strict'

// El flujo de diseño con agentes simulados y con el compilador y el examen reales del núcleo. No usa red ni proveedores.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { design } = require('../plugins/aether-codex/lib/design.js')

const FEATURE = 'specs/001-demo'
const INTENT = '«Quiero que la demo salude.»'
const SECRET = 'prueba-secreta-c1'

const SPEC = '# Saludo\n\n## Criteria\n\n- C1: La demo saluda. «salude»\n\n## Requirements\n\n- R1: `saludo.txt` contiene hola. Serves: C1\n'
const PLAN = '# Plan\n\n## Design\n\n`saludo.txt` en la raíz. Serves: C1\n'
const TASKS = [
  '# Tareas',
  '',
  '**Spec:** [spec.md](spec.md)',
  '',
  '## Global Constraints',
  '',
  '- Node 22.',
  '',
  '## Aether Execution',
  '',
  '- Test command: `true`',
  '- Max agents: 200',
  '',
  '### Task 1: Escribir el saludo',
  '',
  '**Aether:**',
  '- Area: core',
  '- Owns: `saludo.txt`',
  '- Depends on: none',
  '- Serves: R1',
  '',
  '**Acceptance:** el archivo existe.',
  '',
].join('\n')

const specAnswer = (extra = {}) => ({ clarify: [], assumptions: [], proposals: [], questions: [], disagreements: [], ...extra })
const planAnswer = (extra = {}) => ({ complexity: '', assumptions: [], questions: [], disagreements: [], ...extra })
const finding = (extra = {}) => ({ severity: 'major', type: 'missing', title: 'Falta un caso', evidence: '`R1`', fix: 'Añadir el caso', ...extra })
const verdict = (value, findings = [], openQuestions = []) => ({ verdict: value, findings, openQuestions })
const revise = () => verdict('revise', [finding()])

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=Prueba', '-c', 'user.email=prueba@example.invalid', ...args], { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}

// Un repositorio con un commit, y el almacén de exámenes en una carpeta de la prueba.
function makeRepo(t, { files = { 'README.md': 'demo\n' }, commit = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aether-design-')))
  const dir = path.join(root, 'repo')
  const shared = path.join(root, 'shared')
  const before = { AETHER_SHARED_DIR: process.env.AETHER_SHARED_DIR, AETHER_DATA_DIR: process.env.AETHER_DATA_DIR }
  process.env.AETHER_SHARED_DIR = shared
  process.env.AETHER_DATA_DIR = shared
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  fs.mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  put(dir, files)
  if (commit) {
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
  }
  return { dir, shared }
}

function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8')
const exists = (dir, name) => fs.existsSync(path.join(dir, name))

const EXAM = {
  '.aether/exam/c1.sh': `# ${SECRET}\ngrep -q hola saludo.txt\n`,
  '.aether/exam/exam.json': JSON.stringify({ tests: [{ id: SECRET, criterion: 'C1', command: 'sh .aether/exam/c1.sh', files: ['c1.sh'] }], notes: '' }),
}

// Los pasos normales de cada puesto. Una prueba cambia los que le interesan: cada lista se consume en orden y su
// último paso se repite.
const STEPS = {
  spec: [({ cwd }) => { put(cwd, { [`${FEATURE}/spec.md`]: SPEC }); return specAnswer() }],
  plan: [({ cwd }) => { put(cwd, { [`${FEATURE}/plan.md`]: PLAN, [`${FEATURE}/tasks.md`]: TASKS }); return planAnswer() }],
  specJudge: [() => verdict('approve')],
  planJudge: [() => verdict('approve')],
  examiner: [({ cwd }) => { put(cwd, EXAM); return { tests: 1 } }],
}

function agents(overrides = {}) {
  const steps = { ...STEPS, ...overrides }
  const calls = []
  const invoke = async (request) => {
    const about = /# This round\n\n(?:Write|Revise|Review) (?:the )?(?:spec |plan )?specs\/001-demo\/(spec|plan)\.md/.exec(request.prompt)
    const seat = request.role === 'examiner' ? 'examiner' : request.role === 'writer' ? about[1] : `${about[1]}Judge`
    const turn = calls.filter((call) => call.seat === seat).length
    calls.push({ seat, ...request })
    return steps[seat][Math.min(turn, steps[seat].length - 1)](request)
  }
  return { invoke, calls, seats: () => calls.map((call) => call.seat) }
}

const run = (repo, team, extra = {}) => design({ cwd: repo.dir, intent: INTENT, feature: '001-demo', invoke: team.invoke, ...extra })

// Una corrección que sí cambia la especificación.
const edits = (extra) => ({ cwd }) => {
  fs.appendFileSync(path.join(cwd, FEATURE, 'spec.md'), '\nCorregido.\n')
  return specAnswer(extra)
}

test('lleva la intención a documentos aprobados y a un examen guardado fuera del repositorio', async (t) => {
  const repo = makeRepo(t)
  const base = git(repo.dir, 'rev-parse', 'HEAD')
  const team = agents()
  const result = await run(repo, team)

  assert.equal(result.status, 'approved', JSON.stringify(result))
  assert.deepEqual(team.seats(), ['spec', 'specJudge', 'plan', 'planJudge', 'examiner'])
  assert.deepEqual(team.calls.map((call) => call.readOnly), [false, true, false, true, false])
  assert.deepEqual(Object.keys(team.calls[0]).sort(), ['cwd', 'prompt', 'readOnly', 'role', 'schema', 'seat'])
  assert.equal(result.base, base)
  assert.deepEqual(result.exam, { status: 'stored', tests: 1 })
  assert.equal(read(repo.dir, `${FEATURE}/intent.md`), `${INTENT}\n`)
  for (const [name, text] of Object.entries({ spec: SPEC, plan: PLAN, tasks: TASKS })) {
    assert.equal(read(repo.dir, `${FEATURE}/${name}.md`), text)
    assert.deepEqual(result.documents[name], { path: `${FEATURE}/${name}.md`, sha256: crypto.createHash('sha256').update(text).digest('hex') })
  }

  // No hay commits, y no queda ningún espacio de trabajo.
  assert.equal(git(repo.dir, 'rev-parse', 'HEAD'), base)
  assert.equal(git(repo.dir, 'status', '--porcelain'), '?? specs/')
  assert.equal(git(repo.dir, 'worktree', 'list').split('\n').length, 1)
  assert.deepEqual(fs.readdirSync(path.join(repo.dir, '.aether/worktrees/design')), [])
})

test('el examen no aparece en el checkout, en el resultado ni en los mensajes de otros roles', async (t) => {
  const repo = makeRepo(t)
  const team = agents()
  const result = await run(repo, team)

  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.equal(JSON.stringify(result).includes(repo.shared), false)
  assert.equal(exists(repo.dir, '.aether/exam'), false)
  assert.equal(spawnSync('grep', ['-rl', SECRET, repo.dir], { encoding: 'utf8' }).stdout, '')
  assert.match(spawnSync('grep', ['-rl', SECRET, repo.shared], { encoding: 'utf8' }).stdout, /exam\.json/)
  assert.equal(team.calls.some((call) => call.prompt.includes(SECRET)), false)
})

test('el Examiner no recibe tasks.md aunque esté en el commit', async (t) => {
  const repo = makeRepo(t, { files: { 'README.md': 'demo\n', [`${FEATURE}/tasks.md`]: 'tareas viejas\n' } })
  let seen
  const team = agents({ examiner: [({ cwd }) => { seen = fs.readdirSync(path.join(cwd, FEATURE)).sort(); put(cwd, EXAM); return { tests: 1 } }] })
  assert.equal((await run(repo, team)).status, 'approved')
  assert.deepEqual(seen, ['intent.md', 'plan.md', 'spec.md'])
})

test('un documento recibe tres revisiones y dos correcciones, y termina en disputa', async (t) => {
  const repo = makeRepo(t)
  const team = agents({ spec: [STEPS.spec[0], edits({ disagreements: ['No aplico el segundo.'] })], specJudge: [revise] })
  const result = await run(repo, team)

  assert.equal(result.status, 'dispute')
  assert.deepEqual(team.seats(), ['spec', 'specJudge', 'spec', 'specJudge', 'spec', 'specJudge'])
  assert.equal(result.dispute.document, 'spec')
  assert.equal(result.dispute.kind, 'limit')
  assert.equal(result.dispute.mechanical, true)
  assert.deepEqual(result.dispute.writer.disagreements, ['No aplico el segundo.'])
  assert.deepEqual(result.verdicts.map((v) => v.round), [1, 2, 3])
  // El Writer recibe los hallazgos, y el Judge los suyos junto con lo que no se aplicó.
  assert.match(team.calls[2].prompt, /\[major\] \[missing\] Falta un caso/)
  assert.match(team.calls[3].prompt, /This is review 2[\s\S]*Falta un caso[\s\S]*No aplico el segundo\./)
  // Los documentos en disputa quedan a la vista del Lead.
  assert.match(read(repo.dir, `${FEATURE}/spec.md`), /Corregido/)
  assert.deepEqual(Object.keys(result.documents), ['intent', 'spec'])
})

test('un rechazo termina el diseño sin pedir correcciones', async (t) => {
  const repo = makeRepo(t)
  const team = agents({ planJudge: [() => verdict('reject', [finding({ severity: 'blocking', type: 'wrong' })])] })
  const result = await run(repo, team)
  assert.equal(result.status, 'dispute')
  assert.equal(result.dispute.document, 'plan')
  assert.equal(result.dispute.kind, 'reject')
  assert.equal(result.dispute.mechanical, false)
  assert.deepEqual(team.seats(), ['spec', 'specJudge', 'plan', 'planJudge'])
})

test('una aprobación con un hallazgo mayor cuenta como petición de cambios; con uno menor, aprueba', async (t) => {
  const repo = makeRepo(t)
  const team = agents({
    spec: [STEPS.spec[0], edits()],
    specJudge: [() => verdict('approve', [finding()]), () => verdict('approve', [finding({ severity: 'minor' })])],
  })
  const result = await run(repo, team)
  assert.equal(result.status, 'approved')
  assert.deepEqual(result.verdicts.map((v) => [v.document, v.given, v.verdict]), [['spec', 'approve', 'revise'], ['spec', 'approve', 'approve'], ['plan', 'approve', 'approve']])
})

test('una marca sin aclarar vuelve al Lead aunque el Writer no la declare; una cita no cuenta', async (t) => {
  const repo = makeRepo(t)
  const text = `${SPEC}\n- [NEEDS CLARIFICATION: ¿en qué idioma?]\n- El texto \`[NEEDS CLARIFICATION: cita]\` es literal.\n`
  const team = agents({ spec: [({ cwd }) => { put(cwd, { [`${FEATURE}/spec.md`]: text }); return specAnswer() }] })
  const result = await run(repo, team)
  assert.equal(result.status, 'clarify')
  assert.deepEqual(result.questions, ['¿en qué idioma?'])
  assert.deepEqual(team.seats(), ['spec'])
  assert.equal(read(repo.dir, `${FEATURE}/spec.md`), text)
})

test('un plan que no pasa aether-plan check vuelve una vez al Writer con los errores', async (t) => {
  const repo = makeRepo(t)
  const broken = ({ cwd }) => { put(cwd, { [`${FEATURE}/plan.md`]: PLAN, [`${FEATURE}/tasks.md`]: TASKS.replace('- Test command: `true`\n', '') }); return planAnswer() }

  const fixed = agents({ plan: [broken, STEPS.plan[0]] })
  assert.equal((await run(repo, fixed)).status, 'approved')
  assert.match(fixed.calls[3].prompt, /"Test command" is missing/)
  assert.equal(fixed.calls[2].cwd, fixed.calls[3].cwd)
  // El Judge recibe lo que imprimió la comprobación.
  assert.match(fixed.calls[4].prompt, /aether-plan check printed:\n\{"ok":true/)

  const other = makeRepo(t)
  const never = agents({ plan: [broken] })
  const result = await run(other, never)
  assert.equal(result.status, 'failed')
  assert.equal(result.step, 'plan-writer')
  assert.match(result.reason, /Test command/)
  assert.deepEqual(never.seats(), ['spec', 'specJudge', 'plan', 'plan'])
  assert.equal(exists(other.dir, `${FEATURE}/tasks.md`), false)
})

test('lo que el Writer escribe fuera de sus documentos no llega al checkout ni al Judge', async (t) => {
  const repo = makeRepo(t)
  const seen = []
  const team = agents({
    plan: [(request) => {
      put(request.cwd, { 'README.md': 'cambiado\n', 'extra.js': 'x\n', [`${FEATURE}/spec.md`]: 'otra cosa\n', [`${FEATURE}/intent.md`]: 'otra intención\n' })
      return STEPS.plan[0](request)
    }],
    planJudge: [({ cwd }) => {
      seen.push(read(cwd, 'README.md'), read(cwd, `${FEATURE}/spec.md`), read(cwd, `${FEATURE}/intent.md`), exists(cwd, 'extra.js'))
      return verdict('approve')
    }],
  })
  assert.equal((await run(repo, team)).status, 'approved')
  assert.deepEqual(seen, ['demo\n', SPEC, `${INTENT}\n`, false])
  assert.equal(read(repo.dir, 'README.md'), 'demo\n')
  assert.equal(read(repo.dir, `${FEATURE}/spec.md`), SPEC)
  assert.equal(exists(repo.dir, 'extra.js'), false)
})

test('un documento que es un enlace no se acepta', async (t) => {
  const repo = makeRepo(t)
  const outside = path.join(path.dirname(repo.dir), 'privado.txt')
  fs.writeFileSync(outside, 'privado\n')
  const team = agents({ spec: [({ cwd }) => { fs.symlinkSync(outside, path.join(cwd, FEATURE, 'spec.md')); return specAnswer() }, () => specAnswer()] })
  const result = await run(repo, team)
  assert.equal(result.step, 'spec-writer')
  assert.match(result.reason, /not a link/)
  assert.equal(exists(repo.dir, `${FEATURE}/spec.md`), false)
})

test('una llamada que falla se repite una vez y conserva el trabajo parcial', async (t) => {
  const repo = makeRepo(t)
  let partial
  const team = agents({
    spec: [
      ({ cwd }) => { put(cwd, { [`${FEATURE}/spec.md`]: 'a medias\n' }); throw new Error('corte') },
      (request) => { partial = read(request.cwd, `${FEATURE}/spec.md`); return STEPS.spec[0](request) },
    ],
  })
  assert.equal((await run(repo, team)).status, 'approved')
  assert.equal(partial, 'a medias\n')
  assert.match(team.calls[1].prompt, /was cut off/)
})

test('dos fallos de la llamada, o uno marcado como definitivo, terminan el diseño', async (t) => {
  const twice = agents({ specJudge: [() => { throw new Error('sin respuesta') }] })
  const result = await run(makeRepo(t), twice)
  assert.deepEqual([result.status, result.step], ['failed', 'spec-judge'])
  assert.match(result.reason, /sin respuesta/)
  assert.deepEqual(twice.seats(), ['spec', 'specJudge', 'specJudge'])

  const once = agents({ specJudge: [() => { throw Object.assign(new Error('bloqueado'), { retryable: false }) }] })
  assert.equal((await run(makeRepo(t), once)).status, 'failed')
  assert.deepEqual(once.seats(), ['spec', 'specJudge'])
})

test('una respuesta sin la forma pedida, o una corrección que no cambia nada, se devuelve una vez', async (t) => {
  const shape = agents({ specJudge: [() => ({ verdict: 'approve' }), () => verdict('approve')] })
  assert.equal((await run(makeRepo(t), shape)).status, 'approved')
  assert.match(shape.calls[2].prompt, /missing findings/)

  const empty = agents({ specJudge: [() => verdict('revise'), () => verdict('approve')] })
  assert.equal((await run(makeRepo(t), empty)).status, 'approved')
  assert.match(empty.calls[2].prompt, /no finding to act on/)

  const idle = agents({ spec: [STEPS.spec[0], () => specAnswer()], specJudge: [revise] })
  const result = await run(makeRepo(t), idle)
  assert.deepEqual([result.status, result.step], ['failed', 'spec-writer'])
  assert.deepEqual(idle.seats(), ['spec', 'specJudge', 'spec', 'spec'])
})

test('el veredicto de un Judge que cambia los documentos no vale', async (t) => {
  const team = agents({ specJudge: [({ cwd }) => { put(cwd, { [`${FEATURE}/spec.md`]: 'reescrita\n' }); return verdict('approve') }] })
  const repo = makeRepo(t)
  const result = await run(repo, team)
  assert.deepEqual([result.status, result.step], ['failed', 'spec-judge'])
  assert.equal(read(repo.dir, `${FEATURE}/spec.md`), SPEC)
})

test('un examen que falla no deshace la aprobación ni revela sus pruebas', async (t) => {
  const leak = agents({ examiner: [({ cwd }) => { put(cwd, EXAM); throw new Error(`falló ${SECRET}`) }] })
  const cut = await run(makeRepo(t), leak)
  assert.equal(cut.status, 'approved')
  assert.deepEqual([cut.exam.status, cut.exam.step], ['failed', 'examiner'])
  assert.equal(JSON.stringify(cut).includes(SECRET), false)

  // El almacén rechaza el índice: el Examiner recibe el detalle, y el resultado no.
  const badIndex = { '.aether/exam/exam.json': EXAM['.aether/exam/exam.json'] }
  const refused = agents({ examiner: [({ cwd }) => { put(cwd, badIndex); return { tests: 1 } }] })
  const result = await run(makeRepo(t), refused)
  assert.equal(result.status, 'approved')
  assert.deepEqual([result.exam.status, result.exam.step], ['failed', 'exam-store'])
  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.match(refused.calls.at(-1).prompt, new RegExp(`${SECRET} names c1\\.sh`))

  const repaired = agents({ examiner: [({ cwd }) => { put(cwd, badIndex); return { tests: 1 } }, STEPS.examiner[0]] })
  assert.deepEqual((await run(makeRepo(t), repaired)).exam, { status: 'stored', tests: 1 })
})

test('un documento que cambia en el checkout durante el diseño no se sobrescribe', async (t) => {
  const repo = makeRepo(t)
  const team = agents({ spec: [(request) => { put(repo.dir, { [`${FEATURE}/spec.md`]: 'del dueño\n' }); return STEPS.spec[0](request) }] })
  const result = await run(repo, team)
  assert.deepEqual([result.status, result.step], ['failed', 'checkout'])
  assert.equal(read(repo.dir, `${FEATURE}/spec.md`), 'del dueño\n')
})

test('un relanzamiento parte del borrador que ya existe', async (t) => {
  const repo = makeRepo(t)
  put(repo.dir, { [`${FEATURE}/intent.md`]: `${INTENT}\n`, [`${FEATURE}/spec.md`]: 'borrador\n' })
  let draft
  const team = agents({ spec: [(request) => { draft = read(request.cwd, `${FEATURE}/spec.md`); return STEPS.spec[0](request) }] })
  assert.equal((await run(repo, team)).status, 'approved')
  assert.equal(draft, 'borrador\n')
  assert.match(team.calls[0].prompt, /An earlier draft is in the folder/)
  assert.doesNotMatch(team.calls[2].prompt, /An earlier draft is in the folder/)
})

test('una entrada que no sirve se rechaza sin llamar a ningún agente', async (t) => {
  const repo = makeRepo(t, { files: { 'sub/a.txt': 'a\n' } })
  const team = agents()
  const cases = {
    'sin argumentos': () => design(),
    'nombre con ruta': () => run(repo, team, { feature: '../001-demo' }),
    'intención vacía': () => run(repo, team, { intent: '  ' }),
    'sin invoke': () => run(repo, team, { invoke: null }),
    'ruta relativa': () => run(repo, team, { cwd: '.' }),
    'una subcarpeta': () => run(repo, team, { cwd: path.join(repo.dir, 'sub') }),
    'sin commits': () => run(makeRepo(t, { commit: false }), team),
    'otra tarjeta': () => {
      put(repo.dir, { [`${FEATURE}/intent.md`]: 'La tarjeta del dueño.\n' })
      return run(repo, team)
    },
  }
  for (const [name, launch] of Object.entries(cases)) {
    const result = await launch()
    assert.deepEqual([result.status, result.step], ['failed', 'validation'], name)
  }
  assert.equal(team.calls.length, 0)
  assert.equal(read(repo.dir, `${FEATURE}/intent.md`), 'La tarjeta del dueño.\n')
})

test('los esquemas son estrictos: sin campos libres y con todos obligatorios', async (t) => {
  const team = agents()
  await run(makeRepo(t), team)
  const visit = (schema) => {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false)
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort())
      Object.values(schema.properties).forEach(visit)
    }
    if (schema.items) visit(schema.items)
  }
  for (const call of team.calls) visit(call.schema)
})

test('quita el espacio que dejó un proceso muerto y respeta el de uno vivo', async (t) => {
  const repo = makeRepo(t)
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  const folder = path.join(repo.dir, '.aether/worktrees/design')
  fs.mkdirSync(folder, { recursive: true })
  const left = path.join(folder, `001-demo-${dead}-0a1b2c3d`)
  const active = path.join(folder, `002-otra-${process.pid}-0a1b2c3d`)
  for (const dir of [left, active]) git(repo.dir, 'worktree', 'add', '-q', '--detach', dir, 'HEAD')
  put(left, EXAM)
  assert.equal((await run(repo, agents())).status, 'approved')
  assert.deepEqual(fs.readdirSync(folder), [path.basename(active)])
})
