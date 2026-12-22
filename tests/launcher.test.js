'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

const root = path.resolve(__dirname,'..')
const launcher = path.join(root,'aeth-codex')
const installer = path.join(root,'scripts/install-local.sh')
const pkg = require('../package.json')

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'aeth-codex-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const cwd = path.join(home,'proyecto con espacios')
  const bin = path.join(home,'.local/bin')
  const target = path.join(bin,'aeth-codex')
  const log = path.join(home,'log')
  fs.mkdirSync(cwd)
  fs.mkdirSync(bin,{recursive:true})
  fs.writeFileSync(path.join(bin,'codex'),`#!/usr/bin/env node
    const args = process.argv.slice(2)
    const env = process.env
    require('node:fs').appendFileSync(env.LOG,JSON.stringify(args)+'\\n')
    if (args[0]==='plugin') {
      if (env.ERROR && args[1]===env.ERROR) process.exit(19)
      if (args[1]==='list') console.log(JSON.stringify({installed:[{
        pluginId:'aether-codex@aether-local',installed:true,enabled:!env.DISABLED,version:'test'
      }]}))
      process.exit(0)
    }
    console.log(JSON.stringify({args,cwd:process.cwd()}))
    process.exit(Number(env.CODE || 0))
  `,{mode:0o755})
  function run(args=[],extra={},cmd=launcher) {
    return spawnSync(cmd,args,{cwd,encoding:'utf8',timeout:6000,
      env:{HOME:home,LOG:log,PATH:bin+':'+path.dirname(process.execPath)+':/usr/bin:/bin',...extra}})
  }
  const calls = ()=>fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s)) : []
  return {cwd,target,run,calls}
}

test('aeth-codex abre un hilo interactivo con la skill explícita sin cambiar permisos ni directorio',t=>{
  const {cwd,run,calls} = fixture(t)
  const r = run([],{CODE:'17'})
  assert.equal(r.status,17,r.stderr)
  const data = JSON.parse(r.stdout)
  assert.equal(data.cwd,cwd)
  assert.equal(data.args.length,2)
  assert.equal(data.args[0],'--')
  assert.match(data.args[1],/^\$aether-codex:aether Activa el Lead/)
  assert.deepEqual(calls()[0],['plugin','list','--marketplace','aether-local','--json'])
})

test('el texto y las opciones se conservan sin evaluar el mensaje como código',t=>{
  const {cwd,run} = fixture(t)
  const flags = ['-C',cwd,'--model','modelo','-p','perfil','--no-alt-screen','-c','foo="con espacios"']
  const text = '--prueba "á" $(touch NO) $HOME *\nsegunda línea'
  const r = run([...flags,'--',text])
  assert.equal(r.status,0,r.stderr)
  const {args} = JSON.parse(r.stdout)
  assert.deepEqual(args.slice(0,-1),[...flags,'--'])
  assert.ok(args.at(-1).endsWith('\n\n'+text))
  assert.equal(fs.existsSync(path.join(cwd,'NO')),false)
})

test('ayuda, versión, vista previa y errores de opciones no arrancan Codex',t=>{
  const {run,calls} = fixture(t)
  assert.match(run(['--help']).stdout,/Uso: aeth-codex/)
  assert.equal(run(['--version']).stdout.trim(),'aeth-codex '+pkg.version)
  assert.match(run(['--dry-run','hola']).stdout,/\$aether-codex:aether/)
  assert.equal(run(['--model']).status,2)
  assert.deepEqual(calls(),[])
})

test('un trabajador o un perfil sin el plugin habilitado no abre el Lead',t=>{
  const {run,calls} = fixture(t)
  assert.equal(run([],{AETHER_CODEX_WORKER:'1'}).status,1)
  assert.equal(calls().length,0)
  const r = run([],{DISABLED:'1'})
  assert.equal(r.status,1)
  assert.match(r.stderr,/install-local.sh/)
  assert.equal(calls().length,1)
  assert.equal(run(['--check']).status,0)
  assert.ok(calls().every(args=>args[0]==='plugin'))
})

test('la instalación local se puede repetir desde otro directorio y deja el comando en PATH',t=>{
  const {run,target,calls} = fixture(t)
  for (let i=0; i<2; ++i) {
    const r = run([],{},installer)
    assert.equal(r.status,0,r.stderr)
    assert.equal(fs.realpathSync(target),launcher)
  }
  assert.deepEqual(calls().slice(0,2),[
    ['plugin','marketplace','add',root,'--json'],['plugin','add','aether-codex@aether-local','--json']
  ])
  assert.equal(run(['--check'],{},'aeth-codex').status,0)
})

test('la instalación respeta archivos ajenos y enlaces rotos antes de tocar el perfil',t=>{
  const {target,run,calls} = fixture(t)
  fs.writeFileSync(target,'otro comando')
  assert.equal(run([],{},installer).status,1)
  assert.equal(fs.readFileSync(target,'utf8'),'otro comando')
  fs.unlinkSync(target)
  fs.symlinkSync('ausente',target)
  assert.equal(run([],{},installer).status,1)
  assert.equal(fs.readlinkSync(target),'ausente')
  assert.deepEqual(calls(),[])
})

test('el instalador no deja un comando nuevo si falla el registro del plugin',t=>{
  const {run,target} = fixture(t)
  assert.equal(run([],{ERROR:'add'},installer).status,19)
  assert.equal(fs.existsSync(target),false)
})
