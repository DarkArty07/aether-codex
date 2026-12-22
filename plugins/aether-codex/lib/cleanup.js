'use strict'

const fs = require('node:fs')
const { files, load, exclusive, assertTerminal } = require('./requests')
const { local } = require('./project')
const { git, head, currentBranch } = require('../core/lib/git')
const run = require('../core/lib/run')

// Solo desregistrar worktrees limpios. La rama de entrega y su historial se conservan.
async function cleanup(repo,id) {
  assertTerminal()
  const f = files(repo,id)
  return exclusive(f.lock,async () => {
    const {request,fingerprint} = load(repo,id)
    const state = run.readJson(f.state)
    const integration = 'aether-codex/' + id
    if (request.kind !== 'swarm' || state.status !== 'complete' || state.fingerprint !== fingerprint ||
        state.branch !== integration || git(['rev-parse',integration],repo.mainRoot).stdout !== state.tip) {
      throw new Error('Solo se pueden retirar copias de una entrega completa y sin cambios')
    }
    const copies = []
    for (const [task,unit] of Object.entries(state.units)) {
      run.assertTaskId(task)
      if (unit.phase !== 'merged' || git(['merge-base','--is-ancestor',unit.commit,state.tip],repo.mainRoot,{allowFail:true}).status) {
        throw new Error('La unidad no pertenece a la entrega')
      }
      copies.push([local(repo.mainRoot,'.aether/worktrees/' + id + '/' + task),run.unitBranch(id,task),unit.commit])
    }
    copies.push([local(repo.mainRoot,'.aether/codex/integration/' + id),integration,state.tip])
    const pending = copies.filter(([dir]) => fs.existsSync(dir))
    for (const [dir,branch,sha] of pending) {
      if (git(['rev-parse','--show-toplevel'],dir).stdout !== dir || currentBranch(dir) !== branch ||
          head(dir) !== sha || git(['status','--porcelain','--ignored'],dir).stdout) throw new Error('Copia modificada en ' + dir)
    }
    for (const [dir] of pending) git(['worktree','remove',dir],repo.mainRoot)
    return {removed:pending.map(([dir])=>dir), retained:integration}
  })
}
module.exports = {cleanup}
