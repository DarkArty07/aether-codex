'use strict'

// Actualización explícita de la dependencia vendorizada. No usa el checkout de trabajo.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const root = path.resolve(__dirname, '..', 'plugins', 'aether-codex')
const source = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'aether-plugin'))
const ref = 'caaa67e7dd39812d2bfce0d9ce8bce711951a89f'
const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' })
const imported = {}
const adapted = {}
function copy(name) {
  if (Object.hasOwn(imported, name)) return
  if (name.startsWith('../')) throw new Error(name)
  const data = git('show', ref + ':plugins/aether/' + name)
  const file = path.join(root, 'core', name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let shipped = data
  if (name === 'lib/common.js') {
    const call = "spawnSync('sh', ['-c', command], options)"
    if (!data.includes(call)) throw new Error('Revisa el adaptador de pruebas del núcleo')
    shipped = data.replace(call, "require('../../lib/sandbox.js').runTest(command, options)")
  }
  if (name === 'lib/wt-gate.js') {
    // Bubblewrap monta el árbol en /work. Traduce solo las ubicaciones TAP.
    const anchor = '  const resolved = path.resolve(wt, loc)'
    if (data.split(anchor).length !== 2) throw new Error('Revisa las rutas TAP del núcleo')
    shipped = data.replace(anchor,
      "  const resolved = path.resolve(wt, loc.startsWith('/work/') ? './' + loc.slice(6) : loc)")
  }
  if (name === 'lib/git.js') {
    // El sandbox de Codex puede devolver EPERM al cerrar un stdin de Node que Git no usa.
    shipped = data.replaceAll('cwd, encoding:', "cwd, stdio: ['ignore','pipe','pipe'], encoding:")
    if (shipped === data) throw new Error('Revisa los descriptores de Git en el núcleo')
  }
  if (shipped !== data) adapted[name] = createHash('sha256').update(shipped).digest('hex')
  fs.writeFileSync(file, shipped)
  if (name.startsWith('bin/')) fs.chmodSync(file, 0o755)
  imported[name] = createHash('sha256').update(data).digest('hex')
  for (const [, sub] of data.matchAll(/require\(['"](\.{1,2}\/[^'"]+)['"]\)/g)) {
    copy(path.posix.join(path.posix.dirname(name), sub))
  }
}
for (const name of ['LICENSE', 'NOTICE', 'bin/aether-exam', 'bin/aether-memory', 'bin/aether-lessons']) copy(name)
for (const lib of ['exam','memory','lessons','plan-compile','guard','ladder','lane-schemas','wt-gate','worktrees','continuity-store','skill-review','plan-number','plan-requirements']) copy('lib/' + lib + '.js')
for (const file of git('ls-tree','-r','--name-only',ref + ':plugins/aether/config').trim().split('\n')) copy('config/' + file)
fs.writeFileSync(path.join(root,'core','origin.json'), JSON.stringify({repository:'DarkArty07/aether-plugin',version:'1.1.3',ref,files:imported,adapted},null,2)+'\n')
