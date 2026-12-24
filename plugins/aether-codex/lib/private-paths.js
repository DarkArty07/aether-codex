'use strict'

const { segmentsOf, dropWrappers, nameOf } = require('../core/lib/bash-parse')

// También hay rutas en opciones con «=», redirecciones pegadas y código de un intérprete.
const privatePath = /(?:^|[\s/'"=<>])(?:-[fg])?(\.aether(?:[-/]|$)|\.codex\/(?:config\.toml|auth\.json|hooks)|\.(?:git|claude|ssh)\/|\.env(?:\.|\b))/
const commonFlags = /^--(?:line-number|fixed-strings|ignore-case|word-regexp|invert-match|files-with-matches|color=(?:always|auto|never))$/
const rgFlags = /^(?:-[.0abcFhHiIlLnNoPpqsSuUvVwxz]+|--(?:hidden|no-ignore(?:-vcs)?|no-config|no-heading|json|smart-case))$/
const grepFlags = /^(?:-[abcEFGhHiIlLnoPqrRsUvVwxzZ]+|--recursive)$/

// Los índices pertenecen al segmento original. Dos argumentos idénticos pueden ser
// el texto a buscar y el archivo de entrada, respectivamente.
function searchText(words, start, name) {
  const rg = name === 'rg'
  const flags = rg ? rgFlags : grepFlags
  const text = new Set()
  let positional
  let implicit = true
  for (let i = start; i < words.length; i++) {
    const arg = words[i]
    if (arg === '--') {
      positional ??= i + 1
      break
    }
    if (/^\d*[<>]/.test(arg)) {
      // Antes de un patrón inequívoco, una redirección o un texto como ">x"
      // entre comillas hacen ambigua la posición del primer archivo.
      if (positional === undefined || words.masks[i][arg.search(/[<>]/)]) return text
      if (/^\d*(?:>>?|<)$/.test(arg)) i++
    } else if (arg === '-e' || arg === '--regexp') {
      implicit = false
      text.add(++i)
    } else if (arg.startsWith('--regexp=') || /^-e./.test(arg)) {
      implicit = false
      text.add(i)
    } else if (rg && arg === '--files') {
      implicit = false
    } else if (rg && /^(?:-g|--i?glob)$/.test(arg)) {
      if (words[++i]?.startsWith('!')) text.add(i)
    } else if (rg && /^(?:-g|--i?glob=)!/.test(arg)) {
      text.add(i)
    } else if (rg && (arg === '-G' || arg === '--glob-not')) {
      text.add(++i)
    } else if (rg && /^(?:-G.|--glob-not=)/.test(arg)) {
      text.add(i)
    } else if (name === 'grep' && /^--exclude(?:-dir)?$/.test(arg)) {
      text.add(++i)
    } else if (name === 'grep' && /^--exclude(?:-dir)?=/.test(arg)) {
      text.add(i)
    } else if (/^-[ABCm]$/.test(arg) || (rg && /^-[tT]$/.test(arg))) {
      i++
    } else if (commonFlags.test(arg) || flags.test(arg) || /^-[ABCm]\d+$/.test(arg)) {
      continue
    } else if (arg.startsWith('-') || /[<>]/.test(arg)) {
      // Una opción desconocida puede consumir el siguiente argumento o cambiar
      // el primer operando a archivo. Solo conservamos los roles ya explícitos.
      return text
    } else {
      positional ??= i
    }
  }
  if (implicit && positional < words.length) text.add(positional)
  return text
}

function literalArguments(words) {
  const args = dropWrappers(words)
  const name = nameOf(args[0] || '')
  const start = words.length - args.length + 1
  if (name === 'rg' || name === 'grep') return searchText(words,start,name)
  const gitGrep = name === 'git' && args[1] === 'grep'
  const text = gitGrep ? searchText(words,start+1,'git grep') : new Set()
  if (name === 'git' && ['grep','ls-files','diff','log','status'].includes(args[1])) {
    const separator = words.indexOf('--',start+1)
    if (separator >= 0) {
      for (let i = separator+1; i < words.length; i++) {
        if (/^:(?:[!^]|\((?:glob,)?exclude(?:,glob)?\))/.test(words[i])) text.add(i)
      }
    }
  } else if (name === 'find') {
    for (let i = start; i < words.length; i++) {
      if (/^-(?:exec|ok)(?:dir)?$/.test(words[i])) break
      if (/^-i?(?:path|name)$/.test(words[i]) &&
          (['!','-not'].includes(words[i-1]) || words[i+2] === '-prune')) text.add(i+1)
    }
  }
  return text
}

// Un comodín sin comillas puede convertirse en varios argumentos, incluidos
// archivos de entrada. Los destinos de redirecciones siempre se comprueban.
function literalWord(words, i) {
  if (/[<>]/.test(words[i]) || /[<>]$/.test(words[i-1])) return false
  return !words.masks[i].some((quoted,j) => !quoted && '*?[{'.includes(words[i][j]))
}

function privateTarget(command) {
  if (!privatePath.test(command)) return null
  for (const words of segmentsOf(command)) {
    const text = literalArguments(words)
    for (const [i,word] of words.entries()) {
      if (text.has(i) && literalWord(words,i)) continue
      const match = privatePath.exec(word)
      if (match) return match[1]
    }
    for (const body of words.heredocs || []) {
      const match = privatePath.exec(body.text)
      if (match) return match[1]
    }
  }
  return null
}

module.exports = { privateTarget }
