'use strict'
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const app = spawn('codex',['app-server'],{stdio:['pipe','pipe','ignore']})
const timer = setTimeout(()=>{app.kill('SIGKILL');process.exitCode = 1},12000)
const write = value => app.stdin.write(JSON.stringify(value)+'\n')
function send(id,method,params) { write({jsonrpc:'2.0',id,method,params}) }
send(1,'initialize',{clientInfo:{name:'aether_test',version:'0.3.0'},capabilities:{experimentalApi:true}})
createInterface({input:app.stdout}).on('line',line=>{
  const message = JSON.parse(line)
  if (message.id === 1) {
    write({jsonrpc:'2.0',method:'initialized',params:{}})
    send(2,'skills/list',{cwds:[process.cwd()],forceReload:true})
  }
  if (message.id === 2) {
    const lead = message.result.data[0].skills.find(s=>s.pluginId==='aether-codex@aether-local')
    if (!lead?.enabled || lead.name !== 'aether-codex:aether') throw new Error('La skill del Lead no se cargó')
    console.log('Skill disponible',lead.name)
    send(3,'hooks/list',{cwds:[process.cwd()]})
  }
  if (message.id === 3) {
    const entry = message.result.data[0]
    const hooks = entry.hooks.filter(h=>h.pluginId==='aether-codex@aether-local' && h.enabled && !h.async)
    if (entry.errors.length || hooks.map(h=>h.eventName).sort().join(',') !== 'preToolUse,sessionStart') throw new Error('Registro de hooks incorrecto')
    console.log('Hooks detectados',hooks.map(h=>[h.eventName,h.trustStatus]))
    clearTimeout(timer)
    app.kill('SIGKILL')
  }
})
