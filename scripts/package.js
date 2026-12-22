'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { validate,root,pkg } = require('./validate')
const files = validate()
const name = pkg.name+'-'+pkg.version
const out = path.join(root,'dist')
fs.mkdirSync(out,{recursive:true})
if (fs.realpathSync(out) !== out) throw new Error('dist debe ser local')
const archive = path.join(out,name+'.tar.gz')
// Solo entradas explícitas. El estado del usuario y los archivos nuevos no viajan en el paquete.
const tar = execFileSync('tar',['--format=gnu','--mtime=@0','--owner=0','--group=0','--numeric-owner',
  '--mode=u+rwX,go+rX,go-w','--no-recursion','--transform=s,^,'+name+'/,','-cf','-','--',...files],
  {cwd:root,maxBuffer:16*1024*1024,env:{PATH:process.env.PATH,LC_ALL:'C'}})
const data = require('node:zlib').gzipSync(tar,{level:9})
const digest = createHash('sha256').update(data).digest('hex')
function replace(file,bytes) {
  const temp = file+'.'+process.pid+'.tmp'
  fs.writeFileSync(temp,bytes,{flag:'wx'})
  fs.renameSync(temp,file)
}
replace(archive,data)
replace(archive+'.sha256',digest+'  '+path.basename(archive)+'\n')
console.log(archive, data.length, digest)
