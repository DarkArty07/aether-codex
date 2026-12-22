'use strict'

const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const run = require('../core/lib/run')

// Reservar antes de enviar. El código de salida de queue no acredita que el hilo haya leído el aviso.
function notify(req, file, status, spawn = spawnSync) {
  if (!req.limits.notify) return
  const note = { id:req.id, session:req.session, status, created:Date.now(), delivery:'uncertain' }
  try { fs.writeFileSync(file,JSON.stringify(note),{ flag:'wx', mode:0o600 }) } catch (err) {
    if (err.code === 'EEXIST') return
    throw err
  }
  const message = 'Aether ' + req.id + ' quedó en ' + status + '. Consulta status ' + req.id +
    ' --ack mediante la skill $aether-codex:aether. Este aviso no concede autorización para ejecutar, reanudar ni integrar.'
  const result = spawn('codex',['queue','--thread',req.session,'--message',message,'--resume'],
    { encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe'] })
  if (result.status === 0 && !result.stderr?.trim() && !/failed|warning|error/i.test(result.stdout || '')) {
    note.delivery = 'queued'
    run.writeJson(file,note)
  }
}
function notice(req,file,ack = false,session = null) {
  if (!fs.existsSync(file)) {
    if (ack) throw new Error('No hay aviso para confirmar')
    return null
  }
  const note = run.readJson(file)
  if (ack) {
    if (req.session !== session || note.id !== req.id || note.session !== session) throw new Error('Otro hilo no puede confirmar la recepción')
    try { fs.writeFileSync(file + '.ack',String(Date.now()),{flag:'wx'}) } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  if (fs.existsSync(file + '.ack')) note.delivery = 'acknowledged'
  return note
}
module.exports = { notify, notice }
