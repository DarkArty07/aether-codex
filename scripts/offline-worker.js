'use strict'

// Solo para el espacio de red desechable de smoke-install.sh. El único servidor es una respuesta simulada.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const zlib = require('node:zlib')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
assert.equal(process.env.HOME,'/lab/home')
assert.deepEqual(Object.keys(require('node:os').networkInterfaces()),['lo'])
const root = process.env.PLUGIN_ROOT
const { project,configure } = require(path.join(root,'lib/project'))
const { execute } = require(path.join(root,'lib/coordinator'))
const { git } = require(path.join(root,'core/lib/git'))
configure()
function responseFor(body) {
  const keys = body.text.format.schema.properties
  if (keys.declined) return {verdict:'ready',findings:[],declined:[],summary:'Respuesta local'}
  if (keys.ruling) return {verdict:'approve',findings:[],ruling:'OK',question:'',guidance:''}
  assert.ok(keys.edits)
  const n = Number(JSON.stringify(body.input).match(/# Brief: Task (\d+):/)[1])
  const [name,code,test] = [
    ['nombre',"s => s.trim() || 'mundo'","nombre(' ') === 'mundo'"],
    ['formula',"b => b ? 'Buenos días' : 'Hola'","formula(false) === 'Hola'"],
    ['saludo',"(s,b) => require('./formula')(b) + ', ' + require('./nombre')(s)",
      "saludo(' Ana ',true) === 'Buenos días, Ana' && saludo('', false) === 'Hola, mundo'"]
  ][n-1]
  const create = (file,after) => ({op:'create',path:file,before:'',after:after+'\n'})
  return {status:'DONE',summary:name,head:'',tests:'',concerns:'',question:'',edits:[
    create(name+'.js','module.exports = '+code),
    create(name+'.test.js',"const "+name+" = require('./"+name+"')\nrequire('node:assert')("+test+")")
  ]}
}
const requests = []
let terminal
let initial
async function testLauncher() {
  // Proyecto propio del perfil desechable. El descubrimiento de hooks se prueba por separado.
  fs.appendFileSync('/lab/home/.codex/config.toml','\n[projects."/lab/project"]\ntrust_level="trusted"\n')
  const env = { ...process.env, TERM:'xterm-256color' }
  delete env.CODEX_THREAD_ID
  terminal = spawn('script',['-qefc',
    'stty cols 126 rows 35; exec aeth-codex --no-daemon --disable hooks -m gpt-5.4', '/dev/null'],
    {env,stdio:['pipe','ignore','ignore']})
  const timer = setTimeout(()=>terminal.kill(),20000)
  try {
    await once(terminal,'exit')
    assert.ok(initial,'Codex no recibió el mensaje de aeth-codex')
    assert.ok(initial.some(text=>text.includes('<name>aether-codex:aether</name>') &&
      text.includes(root+'/skills/aether/SKILL.md')), 'Falta la skill instalada en el primer turno')
    console.log('aeth-codex abrió la terminal de Codex y cargó la skill instalada en el primer turno.')
  } finally { clearTimeout(timer) }
}
const server = http.createServer(async (req,res) => {
  if (!req.url.endsWith('/responses')) {
    res.writeHead(404)
    return res.end()
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const body = JSON.parse(req.headers['content-encoding'] === 'zstd' ? zlib.zstdDecompressSync(raw) : raw)
  if (terminal) {
    const texts = body.input.filter(e=>e.role==='user').flatMap(e=>e.content.map(c=>c.text || ''))
    if (texts.some(text=>text.startsWith('$aether-codex:aether Activa el Lead'))) {
      initial = texts
      terminal.kill()
    }
    return res.end()
  }
  requests.push(body)
  const result = responseFor(body)
  const item = { type:'message',id:'msg_test',role:'assistant',status:'completed',
    content:[{type:'output_text',text:JSON.stringify(result),annotations:[]}] }
  const response = { id:'resp_test',object:'response',model:body.model,created_at:1700000000,output:[],status:'in_progress' }
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
  for (const event of [
    {type:'response.created',response},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item], usage:{
      input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:5},
      output_tokens_details:{reasoning_tokens:2}
    }}}
  ]) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
server.listen(0,'127.0.0.1',async () => {
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/v1'
    Object.assign(process.env,{ OPENAI_BASE_URL:url, CODEX_API_KEY:'simulated',OPENAI_API_KEY:'simulated' })
    const { id } = require('/lab/request.json')
    const result = await execute(project(),id,{},{
      confirm:async (repo,{request,fingerprint})=>({fingerprint,session:request.session,kind:'simulation'})
    })
    assert.equal(result.status,'complete',result.reason)
    assert.equal(requests.length,7)
    assert.equal(result.usage.input,700)
    assert.equal(result.usage.output,140)
    assert.equal(git(['rev-list','--merges','--count',result.branch],process.cwd()).stdout,'3')
    assert.equal(git(['status','--porcelain'],process.cwd()).stdout,'')
    assert.equal(require(path.join(result.path,'saludo.js'))(' Ana ',true),'Buenos días, Ana')
    console.log('Siete invocaciones de codex exec con respuestas simuladas. Tres unidades integradas y una revisión final.')
    await testLauncher()
  } catch (err) {
    console.error('Solicitudes recibidas', requests.length, err)
    process.exitCode = 1
  } finally { server.close() }
})
