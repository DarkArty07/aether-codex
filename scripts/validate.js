'use strict'

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const root = path.resolve(__dirname,'..')
const plugin = 'plugins/aether-codex'
const file = name => path.join(root,name)
const get = name => fs.readFileSync(file(name),'utf8')
const data = name => JSON.parse(get(name))
const hash = name => createHash('sha256').update(fs.readFileSync(file(name))).digest('hex')
const origin = data(plugin+'/core/origin.json')
const pkg = data('package.json')
const manifest = data(plugin+'/.codex-plugin/plugin.json')
const market = data('.agents/plugins/marketplace.json')
const deliver = [
  '.agents/plugins/marketplace.json','LICENSE','README.md','package.json','aeth-codex',
  'docs/design.md','docs/live-validations.md','docs/migration-analysis.md','docs/usage.md',
  'scripts/import-core.js','scripts/discovery.js','scripts/offline-worker.js',
  'scripts/package.js','scripts/validate.js','scripts/smoke-install.sh','scripts/install-local.sh',
  'tests/launcher.test.js','tests/knowledge.test.js','tests/pricing.test.js',
  'tests/design.test.js','tests/host.test.js','tests/executors.test.js','tests/fixture.js','tests/pipeline.test.js','tests/swarm.test.js'
]
function validate() {
  assert.equal(manifest.name,pkg.name)
  assert.equal(manifest.version,pkg.version)
  assert.equal(market.name,'aether-local')
  assert.equal(market.plugins[0].source.path,'./'+plugin)
  assert.equal(market.plugins[0].name,pkg.name)
  assert.equal(manifest.skills,'./skills/')
  assert.equal(manifest.mcpServers,'./.mcp.json')
  const mcp = data(plugin+'/.mcp.json').mcpServers.aether_codex
  assert.equal(mcp.command,'aeth-codex')
  assert.deepEqual(mcp.args,['--knowledge-server'])
  assert.match(get(plugin+'/skills/aether/SKILL.md'),/^---\nname: aether\ndescription: .+\n---/)
  assert.match(get(plugin+'/skills/aether/agents/openai.yaml'),/allow_implicit_invocation: false/)
  const events = data(plugin+'/'+manifest.hooks).hooks
  for (const event of ['PreToolUse','SessionStart']) {
    const handler = events[event][0].hooks[0]
    assert.equal(handler.command,'node "$PLUGIN_ROOT/hooks/codex.js"')
    assert.ok(!handler.async)
  }
  assert.equal(origin.ref,'e7f657e8531d370b6c2783f273e3dc8655223c59')
  assert.equal(origin.version,'1.1.3')
  const runtime = [
    'LICENSE','NOTICE','.codex-plugin/plugin.json','.mcp.json','examples/tasks.md','hooks/hooks.json','hooks/codex.js',
    'skills/aether/SKILL.md','skills/aether/agents/openai.yaml','bin/aether-codex','core/bin/aether-plan','core/origin.json',
    ...Object.keys(origin.files).map(f=>'core/'+f),
    ...['writer-spec','writer-plan','judge','examiner'].map(n=>'prompts/design/'+n+'.md'),
    ...['cleanup','coordinator','design','edits','executors','knowledge','knowledge-server','notify','private-paths','project','requests','sandbox','swarm'].map(n=>'lib/'+n+'.js')
  ]
  const files = [...deliver,...runtime.map(n=>plugin+'/'+n)].sort()
  const core = plugin+'/core/'
  for (const [name,sha] of Object.entries(origin.files)) {
    assert.match(name,/^(?:bin\/aether-[a-z-]+|lib\/(?:harness\/)?[a-z0-9.-]+\.js|config\/(?:models\/)?[a-z0-9.-]+\.json|LICENSE|NOTICE)$/)
    assert.equal(hash(core+name),origin.adapted[name] || sha,'Cambió '+name)
  }
  for (const name of files) {
    const resolved = file(name)
    assert.equal(fs.realpathSync(resolved),resolved)
    assert.ok(fs.statSync(resolved).isFile(),name)
    const text = get(name)
    if (name.endsWith('.json')) JSON.parse(text)
    if (name.includes('/bin/') || name === 'aeth-codex' || name === 'scripts/install-local.sh') fs.accessSync(resolved,fs.constants.X_OK)
    if (name.endsWith('.js') || name.includes('/bin/')) {
      new vm.Script(text,{filename:resolved})
      if (name.startsWith(plugin)) for (const [,ref] of text.matchAll(/require\(['"](\.\.?\/[^'"]+)['"]\)/g)) {
        const target = path.relative(root,require.resolve(path.resolve(path.dirname(resolved),ref)))
        assert.ok(files.includes(target),name+' necesita '+target)
      }
    }
  }
  assert.equal(hash(plugin+'/LICENSE'),hash(core+'LICENSE'))
  assert.equal(hash(plugin+'/NOTICE'),hash(core+'NOTICE'))
  return files
}
if (require.main === module) console.log('Manifiesto, marketplace, dependencias y archivos validados ('+validate().length+').')
module.exports = { validate,root,pkg }
