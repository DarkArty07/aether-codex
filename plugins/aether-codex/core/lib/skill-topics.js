'use strict'

// Uncovered practical topics by visible signals (spec 037 R12, R13, R16):
// file, dependency and intent signals minus installed skill coverage.
// Family: skill.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { repoPaths } = require('./git.js')
const { checkSkillFile } = require('./skill-brief.js')
const {
  CONFIG_FILE,
  loadSkillsConfig,
  readInstalls,
  readNotices,
  recordNotice,
  canonicalRepo,
} = require('./skill-registry.js')
const { mainRootOf } = require('./skill-loads.js')

function shallowNames(root) {
  const names = []
  function walk(dir, depth) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      if (entry.isFile()) names.push(entry.name)
      else if (entry.isDirectory() && depth === 0) walk(path.join(dir, entry.name), 1)
    }
  }
  walk(root, 0)
  return names
}

function fileSignal(names, signal) {
  const wanted = String(signal)
  if (wanted.startsWith('.') && !wanted.slice(1).includes('.')) {
    const suffix = wanted.toLowerCase()
    return names.some((name) => name.toLowerCase().endsWith(suffix))
  }
  return names.some((name) => name === wanted || name.toLowerCase() === wanted.toLowerCase())
}

function addRequirementNames(text, declare) {
  for (const line of text.split(/\r?\n/)) {
    const code = line.replace(/#.*$/, '').trim()
    if (!code || code.startsWith('-')) continue
    const match = code.match(/^([a-z0-9][a-z0-9._-]*)/)
    if (match) declare(match[1], false)
  }
}

// The sections of pyproject.toml that list what only the development of the project needs.
const DEV_SECTION = /^(?:dependency-groups|tool\.poetry\.(?:dev-dependencies|group\..+)|tool\.pdm\.dev-dependencies|tool\.uv)$/

function isPyprojectArraySection(section, key) {
  if (section === 'project' && key === 'dependencies') return true
  if (section === 'project.optional-dependencies' || section === 'dependency-groups') return true
  if (section === 'tool.pdm.dev-dependencies') return true
  if (section === 'tool.uv' && key === 'dev-dependencies') return true
  return section.endsWith('.dependencies') && key === 'dependencies'
}

function addPyprojectNames(text, declare) {
  let section = ''
  let inDepArray = false
  const add = (name) => declare(name, DEV_SECTION.test(section))
  const addQuoted = (segment) => {
    for (const quoted of segment.matchAll(/["']\s*([a-z0-9][a-z0-9._-]*)/g)) add(quoted[1])
  }
  for (const line of text.split(/\r?\n/)) {
    const code = line.replace(/#.*$/, '')
    if (inDepArray) {
      const end = code.indexOf(']')
      addQuoted(end >= 0 ? code.slice(0, end) : code)
      if (end >= 0) inDepArray = false
      continue
    }
    const header = code.match(/^\s*\[([^\]]+)\]/)
    if (header) {
      section = header[1].trim()
      continue
    }
    if (/^tool\.poetry\.(?:dev-)?dependencies$/.test(section) || /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)) {
      const pkg = code.match(/^\s*([a-z0-9][a-z0-9._-]*)\s*=/)
      if (pkg) add(pkg[1])
      continue
    }
    const arr = code.match(/^\s*([a-z0-9._-]+)\s*=\s*\[(.*)$/)
    if (arr && isPyprojectArraySection(section, arr[1])) {
      const rest = arr[2]
      const end = rest.indexOf(']')
      addQuoted(end >= 0 ? rest.slice(0, end) : rest)
      if (end < 0) inDepArray = true
    }
  }
}

// The packages the project declares, each name whole: a longer name, or a description that merely contains it, is not that
// package. Answers a Map from the name to whether it only serves development; a package also declared for use does not.
function declaredPackages(root) {
  const packages = new Map()
  const declare = (name, dev) => packages.set(name, dev && packages.get(name) !== false)
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    for (const [key, dev] of [['dependencies', false], ['devDependencies', true], ['optionalDependencies', false]]) {
      for (const name of Object.keys(pkg[key] || {})) declare(name.toLowerCase(), dev)
    }
  } catch {}
  try {
    addRequirementNames(fs.readFileSync(path.join(root, 'requirements.txt'), 'utf8').toLowerCase(), declare)
  } catch {}
  try {
    addPyprojectNames(fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8').toLowerCase(), declare)
  } catch {}
  return packages
}

function dependencyNames(root) {
  return new Set(declaredPackages(root).keys())
}

// Whole-word match: the word, or its plural, never a part of a longer word ("colab" is not in "colaborar").
function wordIn(text, word) {
  const wanted = String(word).trim().toLowerCase()
  if (!wanted) return false
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?:e?s)?(?![\\p{L}\\p{N}])`, 'u').test(String(text).toLowerCase())
}

function readIntentText(cwd, intentPath) {
  const files = []
  if (intentPath) files.push(path.resolve(cwd || '.', intentPath))
  else {
    try {
      const feature = JSON.parse(fs.readFileSync(path.join(cwd || '.', '.specify', 'feature.json'), 'utf8'))
      if (typeof feature.feature_directory === 'string' && feature.feature_directory) {
        files.push(path.join(cwd || '.', feature.feature_directory, 'intent.md'))
      }
    } catch {}
  }
  return files.map((file) => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return ''
    }
  }).join('\n').toLowerCase()
}

function frontBlob(dir) {
  try {
    // Reuse the skill validator so missing or invalid metadata cannot provide coverage.
    const metadataProblems = checkSkillFile(dir).filter((problem) => !problem.startsWith('SKILL.md has '))
    if (metadataProblems.length) return ''
    const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')
    const block = (text.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || ''
    const fields = []
    const lines = block.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const field = lines[i].match(/^(name|description):\s*(.*)$/)
      if (!field) continue
      let value = field[2].replace(/\s+#.*$/, '')
      // Include YAML block scalars and multiline quoted descriptions, never the body.
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) {
        value += `\n${lines[++i].trim()}`
      }
      fields.push(value)
    }
    return fields.join('\n').toLowerCase()
  } catch {
    return ''
  }
}

// The installs that count for the project at `cwd` (spec 060, finding 4): global ones and those
// recorded for this repository, and only while their folder still exists on disk.
function readProjectInstalls({ dataDir, cwd }) {
  if (!dataDir) return []
  const here = canonicalRepo({ repo: mainRootOf(cwd || process.cwd()) })
  return readInstalls(dataDir).filter((entry) => {
    if (!entry || typeof entry !== 'object') return false
    if (typeof entry.path !== 'string' || !entry.path || !fs.existsSync(entry.path)) return false
    if (entry.scope === 'global') return true
    return canonicalRepo(entry) === here
  })
}

// The installs of this repository whose folder the owner removed (spec 060, fourth review finding 2): the record stays,
// the folder is gone, and no install of the same name is still on disk. A record whose project folder (entry.repo, the
// worktree or checkout it was installed in) no longer exists was not removed by the owner: the worktree went (sixth review, finding 1).
function removedInstalls({ dataDir, cwd }) {
  if (!dataDir) return []
  const here = canonicalRepo({ repo: mainRootOf(cwd || process.cwd()) })
  const live = new Set(readProjectInstalls({ dataDir, cwd }).map((entry) => entry.name))
  return readInstalls(dataDir).filter((entry) => {
    if (!entry || typeof entry !== 'object' || entry.scope === 'global') return false
    if (typeof entry.name !== 'string' || !entry.name || typeof entry.path !== 'string' || !entry.path) return false
    if (typeof entry.repo !== 'string' || !entry.repo || !fs.existsSync(entry.repo)) return false
    if (fs.existsSync(entry.path) || live.has(entry.name)) return false
    return canonicalRepo(entry) === here
  })
}

function installedBlobs({ cwd, home, dataDir }) {
  const blobs = []
  const roots = new Set()
  const working = cwd || process.cwd()
  try {
    const paths = repoPaths(working)
    roots.add(paths.worktree)
    roots.add(paths.mainRoot)
  } catch {
    roots.add(path.resolve(working))
  }
  roots.add(home || os.homedir())
  for (const root of roots) {
    if (!root) continue
    for (const folder of [path.join(root, '.agents', 'skills'), path.join(root, '.claude', 'skills')]) {
      let entries
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        blobs.push(frontBlob(path.join(folder, entry.name)))
      }
    }
  }
  if (dataDir) {
    for (const entry of readProjectInstalls({ dataDir, cwd: working })) {
      const blob = typeof entry.path === 'string' && entry.path ? frontBlob(entry.path) : ''
      if (blob) blobs.push(blob)
    }
  }
  return blobs
}

function topicCovered(blobs, topic) {
  const keys = [topic.id, ...(Array.isArray(topic.skillKeywords) ? topic.skillKeywords : [])]
    .filter((key) => typeof key === 'string' && key.trim())
  return keys.some((key) => blobs.some((blob) => wordIn(blob, key)))
}

function topicSignaled(topic, { names, deps, words }) {
  const files = Array.isArray(topic.files) ? topic.files : []
  const dependencies = Array.isArray(topic.dependencies) ? topic.dependencies : []
  const topicWords = Array.isArray(topic.words) ? topic.words : []
  if (files.some((signal) => fileSignal(names, signal))) return true
  if (dependencies.some((dep) => typeof dep === 'string' && dep && deps.has(dep.toLowerCase()))) return true
  if (words && topicWords.some((word) => typeof word === 'string' && wordIn(words, word))) return true
  return false
}

function detectUncoveredTopics({ cwd, home, dataDir, session = null, intentPath = null, config = null } = {}) {
  const loaded = config || loadSkillsConfig()
  const topics = Array.isArray(loaded.topics) ? loaded.topics : []
  let root = cwd || process.cwd()
  try { root = repoPaths(root).worktree } catch {}
  const names = shallowNames(root)
  const deps = dependencyNames(root)
  const words = readIntentText(root, intentPath)
  const blobs = installedBlobs({ cwd: root, home, dataDir })
  const repo = canonicalRepo({ repo: mainRootOf(root) })
  const already = new Set()
  if (dataDir) {
    for (const notice of readNotices(dataDir)) {
      if (notice.kind !== 'topic-search' || notice.session !== session) continue
      if (canonicalRepo(notice) !== repo) continue
      already.add(notice.name)
    }
  }
  return topics.filter((topic) => topic && typeof topic.id === 'string' && !already.has(topic.id) && topicSignaled(topic, { names, deps, words }) && !topicCovered(blobs, topic))
    .map((topic) => ({ id: topic.id, label: typeof topic.label === 'string' && topic.label ? topic.label : topic.id }))
}

function topicLine(topics) {
  if (!topics.length) return null
  const labels = topics.map((topic) => topic.label).join(', ')
  return `Aether: visible signals of ${labels}. Load aether:skills and search for a skill before the plan.`
}

function startupTopicNotice({ cwd, home, dataDir, session, config = null } = {}) {
  const topics = detectUncoveredTopics({ cwd, home, dataDir, session, config })
  if (!topics.length || !dataDir) return topics.length ? topicLine(topics) : null
  const repo = mainRootOf(cwd)
  for (const topic of topics) {
    recordNotice(dataDir, { session: session ?? null, repo, kind: 'topic-search', name: topic.id })
  }
  return topicLine(topics)
}

function intentPathOf(file, cwd) {
  if (typeof file !== 'string' || !file.trim()) return null
  const abs = path.resolve(cwd || '.', file)
  const roots = [cwd || '.']
  for (const probe of [cwd || '.', path.dirname(abs)]) {
    try { roots.unshift(repoPaths(probe).worktree) } catch {}
  }
  for (const root of roots) {
    const rel = path.relative(root, abs).split(path.sep).join('/')
    if (/^specs\/\d+-[^/]+\/intent\.md$/.test(rel)) return abs
  }
  return null
}

const VALID_TOPIC_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
// One search topic: a lowercase hyphenated id of 1 to 3 words, so a scout
// answer never becomes a command or a huge query. Checked in three places:
// the flow, the mod and main. Defined here so skill-design.js and deriveTopics share it.
const TOPIC_PATTERN = /^[a-z0-9]{1,24}(-[a-z0-9]{1,24}){0,2}$/

// The files that show what a project is written in: its manifests and its source files.
const LANGUAGE_FILES = [
  [['project.godot', '.gd', '.tscn'], 'godot'],
  [['Cargo.toml', '.rs'], 'rust'],
  [['go.mod', '.go'], 'golang'],
  [['Gemfile'], 'ruby'],
  [['composer.json'], 'php'],
  [['.py'], 'python'],
  [['.ts', '.tsx'], 'typescript'],
]

// The files that show something else the project uses.
const OTHER_FILES = [
  [['.vue'], 'vue'],
  [['.svelte'], 'svelte'],
  [['.sql'], 'sql'],
  [['.tf'], 'terraform'],
  [['Dockerfile'], 'docker'],
]

function foldText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
}

function normalizeTopicId(raw) {
  const id = foldText(raw)
    .replace(/^@/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!id || /^\d+$/.test(id) || id.length < 2 || id.length > 50) return null
  return VALID_TOPIC_ID.test(id) ? id : null
}

function readDocumentText(cwd, documentPath) {
  if (typeof documentPath !== 'string' || !documentPath.trim()) return ''
  try {
    return fs.readFileSync(path.resolve(cwd || '.', documentPath), 'utf8').toLowerCase()
  } catch {
    return ''
  }
}

function buildStopWords(loaded, hasCustomConfig) {
  const list = []
  if (Array.isArray(loaded.stopWords)) list.push(...loaded.stopWords)
  else if (!hasCustomConfig) {
    try { list.push(...loadSkillsConfig().stopWords) } catch {}
  }
  if (loaded.repeat && Array.isArray(loaded.repeat.stopwords)) {
    list.push(...loaded.repeat.stopwords)
  }
  return new Set(list.map(foldText).filter(Boolean))
}

function extractTextTokens(rawText, stopWords) {
  const tokens = []
  for (const part of foldText(rawText).split(/[^a-z0-9-]+/)) {
    const id = part.replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-')
    if (!id || id.length < 3 || id.length > 50 || /^\d+$/.test(id)) continue
    if (!VALID_TOPIC_ID.test(id) || stopWords.has(id)) continue
    tokens.push(id)
  }
  return tokens
}

// The technical terms (config techTerms: technologies, formats, engines, platforms). A custom config without them has none.
function techTermsOf(loaded, hasCustomConfig) {
  if (Array.isArray(loaded.techTerms)) return loaded.techTerms
  if (hasCustomConfig) return []
  try {
    const parsed = JSON.parse(fs.readFileSync(process.env.AETHER_SKILLS_CONFIG || CONFIG_FILE, 'utf8'))
    return Array.isArray(parsed.techTerms) ? parsed.techTerms : []
  } catch {
    return []
  }
}

// The technologies the rule knows by name: the ids of the config topics, the ones a file shows and the technical terms.
// A word of a config topic (its words or skillKeywords) never becomes a topic of its own: topicSignaled gives its config
// topic by the word, so "modelo" or "compose" give no topic (spec 060, fifth review, finding 1).
function knownTechnologies(loaded, hasCustomConfig) {
  const known = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const word = foldText(value).trim()
    if (VALID_TOPIC_ID.test(word)) known.add(word)
  }
  for (const topic of Array.isArray(loaded.topics) ? loaded.topics : []) {
    if (!topic || typeof topic !== 'object') continue
    add(topic.id)
  }
  for (const [, topicId] of [...LANGUAGE_FILES, ...OTHER_FILES]) add(topicId)
  for (const term of techTermsOf(loaded, hasCustomConfig)) add(term)
  return known
}

// The topic a package stands for (issue #380): the known technology it belongs to, by its scope (`@angular/core`,
// `@sveltejs/kit`) or by its name with or without the js ending (`kafkajs`, `next`), or else the package itself. Null for a
// type declaration (`@types/node`), which says nothing that its own package does not.
function packageTopic(name, technologies) {
  if (name.startsWith('@types/')) return null
  const base = normalizeTopicId(name.startsWith('@') ? name.split('/')[0] : name)
  const technology = base && [base, base.replace(/-?js$/, ''), `${base}js`].find((id) => technologies.has(id))
  return technology ? { id: technology, known: true } : { id: normalizeTopicId(name), known: false }
}

// The only words of a text that may become a topic (spec 060), each with its topic: the known technologies and the names of
// the project's packages, whatever each one serves. The name of a package that is known by a longer one (`next`, for nextjs)
// is a common word, so it names nothing (issue #380). Phrases are matched whole by topicSignaled.
function textVocabulary(technologies, packages) {
  const vocabulary = new Map([...technologies].map((id) => [id, id]))
  for (const { name, id } of packages) {
    const word = normalizeTopicId(name)
    if (word && !vocabulary.has(word) && id !== `${word}js`) vocabulary.set(word, id)
  }
  return vocabulary
}

// Deterministic rule-based topic derivation from config topics, manifests, declared packages, shallow file extensions, and
// technical tokens in text/intent/document, minus topics already covered by an installed skill. A search has few places, so
// the order counts (issue #380): the config topics, what the project is written in, the known technologies of its packages, the
// other technologies its files show, and last the packages it only uses. A package that only serves development is a topic when
// it is a known technology or when a text names it. When the call has a text, an intent or a document, the topics that come from
// them go first (spec 060).
function deriveTopics({ cwd, text = '', intentPath = null, documentPath = null, home, dataDir, config = null } = {}) {
  const loaded = config || loadSkillsConfig()
  let root = cwd || process.cwd()
  try { root = repoPaths(root).worktree } catch {}
  const names = shallowNames(root)
  const declared = declaredPackages(root)
  const deps = new Set(declared.keys())
  // Only an explicit card: the fallback to .specify/feature.json would bring in another feature's intent (spec 060, third review finding 1).
  const intentText = intentPath ? readIntentText(root, intentPath) : ''
  const docText = readDocumentText(root, documentPath)
  const rawText = [text, intentText, docText]
    .filter((part) => typeof part === 'string' && part.trim())
    .join('\n')
    .toLowerCase()
  const blobs = installedBlobs({ cwd: root, home, dataDir })
  const stopWords = buildStopWords(loaded, Boolean(config))
  const technologies = knownTechnologies(loaded, Boolean(config))
  const packages = [...declared]
    .map(([name, dev]) => ({ name, dev, ...packageTopic(name, technologies) }))
    .filter(({ id }) => id && !stopWords.has(id))
  const vocabulary = textVocabulary(technologies, packages)
  const hasText = Boolean((typeof text === 'string' && text.trim()) || intentPath || documentPath)
  const candidates = new Map()

  // A topic keeps the first place it was found in; it counts as a text topic when any signal of it is in the text.
  function consider(candidate, fromText) {
    // A topic the search cannot use (a scoped package name, say) never takes one of the places (spec 060, fourth review finding 1).
    if (!candidate || !VALID_TOPIC_ID.test(candidate.id) || !TOPIC_PATTERN.test(candidate.id)) return
    const known = candidates.get(candidate.id)
    if (known) {
      known.fromText = known.fromText || fromText
      return
    }
    // The label with spaces is the query and the keyword that the design flow gives the same id (issue #374, finding 10).
    const label = typeof candidate.label === 'string' && candidate.label ? candidate.label : candidate.id.split('-').join(' ')
    candidates.set(candidate.id, { ...candidate, label, fromText })
  }

  const configTopics = Array.isArray(loaded.topics) ? loaded.topics : []
  for (const topic of configTopics) {
    if (!topic || typeof topic.id !== 'string' || !VALID_TOPIC_ID.test(topic.id)) continue
    const viaText = topicSignaled(topic, { names: [], deps: new Set(), words: rawText })
    const viaFiles = topicSignaled(topic, { names, deps, words: '' })
    if (viaText || viaFiles) consider(topic, viaText)
  }

  const shownBy = (table) => table.filter(([signals]) => signals.some((signal) => fileSignal(names, signal))).map(([, id]) => id)
  const used = packages.filter((entry) => entry.known).map((entry) => entry.id)
  const helpers = packages.filter((entry) => !entry.known && !entry.dev).map((entry) => entry.id)
  // The package of a language (`typescript`) shows it too, when no source file is near the root.
  const languages = [...shownBy(LANGUAGE_FILES), ...used.filter((id) => LANGUAGE_FILES.some(([, language]) => language === id))]
  for (const id of [...languages, ...used, ...shownBy(OTHER_FILES), ...helpers]) consider({ id }, false)

  for (const token of extractTextTokens(rawText, stopWords)) {
    if (vocabulary.has(token)) consider({ id: vocabulary.get(token) }, true)
  }

  // A derived topic is also covered by its label ("React Native"), as the search itself reads it, so it takes no place in vain.
  const covered = (topic) => topicCovered(blobs, topic.skillKeywords ? topic : { ...topic, skillKeywords: [topic.label] })
  const uncovered = [...candidates.values()].filter((candidate) => !covered(candidate))
  if (hasText) uncovered.sort((a, b) => Number(b.fromText) - Number(a.fromText))
  // A config topic keeps its skillKeywords, so the search matches its obvious results (docker-* for containers) (spec 060, seventh review finding 1).
  return uncovered.map(({ id, label, skillKeywords }) => ({ id, label, ...(Array.isArray(skillKeywords) && skillKeywords.length > 0 ? { skillKeywords } : {}), source: 'rule' }))
}

module.exports = {
  detectUncoveredTopics,
  readProjectInstalls,
  topicLine,
  startupTopicNotice,
  shallowNames,
  fileSignal,
  dependencyNames,
  installedBlobs,
  removedInstalls,
  topicCovered,
  intentPathOf,
  wordIn,
  readIntentText,
  deriveTopics,
  TOPIC_PATTERN,
}
