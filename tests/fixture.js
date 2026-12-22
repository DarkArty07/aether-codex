'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { git } = require('../plugins/aether-codex/core/lib/git')
const { project,configure } = require('../plugins/aether-codex/lib/project')
const { prepare } = require('../plugins/aether-codex/lib/requests')
const { execute } = require('../plugins/aether-codex/lib/coordinator')

const session = '11111111-2222-3333-4444-555555555555'
function setup(t,{ count = 3, command = 'node check.js', limits = {}, extra = {} } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'codex-aether-')))
  const cwd = path.join(temp,'project with spaces')
  fs.mkdirSync(cwd)
  const vars = { AETHER_SHARED_DIR:path.join(temp,'shared'), AETHER_DATA_DIR:path.join(temp,'data'),
    GIT_CONFIG_GLOBAL:'/dev/null', HOME:path.join(temp,'home'), CODEX_HOME:path.join(temp,'home/.codex') }
  const original = { ...process.env }
  Object.assign(process.env,vars)
  configure()
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env,original)
    fs.rmSync(temp,{recursive:true,force:true})
  })
  const g = (...args) => git(args,cwd).stdout
  g('init','-q','-b','main')
  g('config','user.name','Test')
  g('config','user.email','test@example.invalid')
  const source = 'specs/001-demo/tasks.md'
  const tasks = ['# Example','','## Aether Execution','- Test command: ' + command,'- Max agents: 20','']
  for (let n=1; n<=count; n++) tasks.push('### Task ' + n + ': Task ' + n,'','**Aether:**','- Area: part-' + n,
    '- Owns: part' + n + '.txt',...(n===3 ? ['- Depends on: Task 1 — data','- Depends on: Task 2 — more data'] : ['- Depends on: none']),
    '','**Acceptance:** part' + n + '.txt contains ok.','')
  const code = [
    'const fs = require("node:fs")',
    'for (let i = 1; i <= 3; i++) if (fs.existsSync("part"+i+".txt") && fs.readFileSync("part"+i+".txt","utf8") !== "ok") throw new Error("bad file")',
    'if (fs.existsSync("part3.txt") && !fs.existsSync("part2.txt")) throw new Error("missing dependency")',
  ].join('\n')
  for (const [rel,body] of Object.entries({[source]:tasks.join('\n'),'check.js':code, ...extra})) {
    const file = path.join(cwd,rel)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,body)
  }
  g('add','.')
  g('commit','-qm','Initial')
  const repo = project(cwd,true)
  const start = () => prepare(repo,{ kind:'swarm',source,session,limits })
  return { cwd,repo,g,temp,source,start }
}
function answer(job,text = 'ok') {
  switch (job.role) {
    case 'implementer': {
      const rel = job.task.owns[0]
      const file = path.join(job.cwd,rel)
      const prior = fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null
      return { status:'DONE',summary:'Changed '+rel,head:'',tests:'',concerns:'',question:'',
        edits: prior === text ? [] : [{ op:prior === null ? 'create' : 'replace',path:rel,before:prior || '',after:text }] }
    }
    case 'supervisor': return { verdict:'approve',findings:[],ruling:'ok',guidance:'',question:'' }
    case 'reviewer': return { verdict:'ready',findings:[],declined:[],summary:'ok' }
    default: throw new Error(job.role)
  }
}
const confirm = async (repo,{fingerprint,request}) => ({ fingerprint,session:request.session,kind:'simulation' })
function run(repo,id,fn = answer,options = {},hooks = {}) {
  return execute(repo,id,options,{confirm,send:async job => ({answer:await fn(job),usage:{input:10,output:4}}),...hooks})
}
module.exports = { setup, run, answer, confirm, session }
