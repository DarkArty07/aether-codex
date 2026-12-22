'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { sharedReadDirs } = require('../core/lib/run')
const { repoPaths } = require('../core/lib/git')

// Linux y WSL2. La capa temporal da escritura a la prueba sin permitirle cambiar el commit revisado.
function runTest(command, options) {
  const args = [
    '--unshare-all','--die-with-parent','--new-session','--clearenv',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--ro-bind-try','/etc/passwd','/etc/passwd','--ro-bind-try','/etc/group','/etc/group',
    '--ro-bind', process.execPath, '/tools/node',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home',
    '--setenv','HOME','/tmp/home','--setenv','TMPDIR','/tmp','--setenv','LANG','C.UTF-8',
    '--setenv','PATH','/tools:/work/node_modules/.bin:/usr/local/bin:/usr/bin:/bin',
    '--setenv','CI','1','--setenv','PYTHONDONTWRITEBYTECODE','1',
    '--overlay-src',fs.realpathSync(options.cwd),'--tmp-overlay','/work','--chdir','/work'
  ]
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir,'npm')
    if (!fs.existsSync(file) || !fs.realpathSync(file).endsWith('/npm/bin/npm-cli.js')) continue
    args.push('--ro-bind', path.resolve(fs.realpathSync(file),'../..'), '/tools/npm-lib',
      '--symlink','npm-lib/bin/npm-cli.js','/tools/npm','--symlink','npm-lib/bin/npx-cli.js','/tools/npx')
    break
  }
  const result = spawnSync('bwrap',[...args,'--','/bin/sh','-c',command], {
    ...options, env:{ PATH:'/usr/bin:/bin', LANG:'C.UTF-8' }
  })
  if (result.error?.code === 'ENOENT' || result.stderr?.toString().startsWith('bwrap:')) {
    throw new Error('Bubblewrap no pudo aislar las pruebas. Comprueba bwrap y los espacios de usuario de Linux')
  }
  return result
}

// Los CLI conservan la autenticación de su perfil. Ninguno ve el almacén de exámenes.
function workerCommand(command,cwd) {
  // El montaje de / por sí solo deja los dispositivos como nodev. Codex necesita
  // /dev/ptmx para ejecutar incluso una lectura del repositorio con unified_exec.
  const args = ['bwrap','--die-with-parent','--new-session','--unshare-pid','--bind','/','/','--proc','/proc','--dev','/dev']
  if (cwd) {
    const { mainRoot, worktree } = repoPaths(cwd)
    args.push('--ro-bind',mainRoot,mainRoot)
    if (!worktree.startsWith(mainRoot + '/') && worktree !== mainRoot) args.push('--ro-bind',worktree,worktree)
  }
  const dirs = new Set()
  for (const base of sharedReadDirs()) {
    const dir = path.join(base,'exams')
    if (fs.existsSync(dir)) dirs.add(fs.realpathSync(dir))
  }
  for (const dir of dirs) args.push('--tmpfs',dir,'--remount-ro',dir)
  return [...args,'--',...command]
}
module.exports = { runTest, workerCommand }
