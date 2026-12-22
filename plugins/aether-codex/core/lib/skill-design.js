'use strict'

// Search, review and byte-for-byte install of skills for full `/aether:design`
// runs (spec 045, R22-R25, spec 046): the scout names up to 3 search topics
// from the intent card, covered topics are never searched, trusted authors
// are downloaded once and pass a deterministic code stage, and anything else
// is queued in the owner's list (pending.jsonl under .aether/).
// Family: skill.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { repoPaths } = require('./git.js')
const runLib = require('./run.js')
const { withLock, writeAtomic } = require('./common.js')
const { checkSkillFile } = require('./skill-brief.js')
const { isHashRejected, loadSkillsConfig, recordInstall, recordRejection } = require('./skill-registry.js')
const { authorOf, readTrusted } = require('./skill-rules.js')
const { installedBlobs, readProjectInstalls, removedInstalls, topicCovered, TOPIC_PATTERN } = require('./skill-topics.js')
const installLib = require('./skill-install.js')

const SKILLS_USAGE = 'usage: aether-plan skills find <feature> [--topic <t>]... | aether-plan skills install <feature> <id> | aether-plan skills discard <id> [--payload <path>]'
const MAX_PER_DESIGN = 3
// One topic first asks each trusted author, then the general search: at most
// 5 authors per topic, in alphabetical order. The rest are not searched and
// land in the result's skipped list, never in its errors.
// Up to 3 download attempts per topic and 3 per design, accepted or not: a
// rejected skill moves the topic on to its next result, a failed download
// ends the topic, and an accepted skill ends it too.
const OWNER_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/
const MAX_OWNERS_PER_TOPIC = 5
const MAX_DOWNLOADS_PER_TOPIC = 3
// A cache hit spends no attempt, but it is a download: a topic stops after this many of them (seventh review, finding 2).
const MAX_CACHED_PER_TOPIC = 3
const MAX_DOWNLOADS_PER_DESIGN = 3
const SKILL_ID = installLib.ID_PATTERN

function worktreeOf(cwd) {
  try {
    return repoPaths(cwd || '.').worktree
  } catch {
    return path.resolve(cwd || '.')
  }
}

// A whole word or its plural, accents folded: never part of a longer word.
function wordHit(text, word) {
  const normalize = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  const wanted = normalize(word).trim()
  if (!wanted) return false
  const parts = wanted.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = `${parts.join('\\s+')}(?:e?s)?`
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u').test(normalize(text))
}

function topicKeys(topic) {
  const keys = [topic && topic.id, ...((topic && Array.isArray(topic.skillKeywords)) ? topic.skillKeywords : [])]
  return keys.filter((key) => typeof key === 'string' && key.trim())
}

function topicQuery(topic) {
  const query = typeof topic.query === 'string' ? topic.query.trim() : ''
  if (query) return query
  const label = typeof topic.label === 'string' ? topic.label.trim() : ''
  if (label) return label
  return String(topic.id || '').split(/[-_]+/).filter(Boolean).join(' ')
}

function skillDirNames(root) {
  const names = []
  for (const folder of [path.join(root, '.agents', 'skills'), path.join(root, '.claude', 'skills')]) {
    let entries = null
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) names.push(entry.name)
    }
  }
  return names
}

function projectRoots(cwd) {
  try {
    const paths = repoPaths(cwd)
    return [...new Set([paths.worktree, paths.mainRoot])]
  } catch {
    return [path.resolve(cwd)]
  }
}

function installedNames({ cwd, home, dataDir }) {
  const names = new Set()
  for (const root of projectRoots(cwd)) {
    for (const name of skillDirNames(root)) names.add(name)
  }
  if (home) {
    for (const name of skillDirNames(home)) names.add(name)
  }
  if (dataDir) {
    for (const entry of readProjectInstalls({ dataDir, cwd })) {
      if (entry && typeof entry.name === 'string' && entry.name) names.add(entry.name)
    }
  }
  return names
}

function installedPairs({ dataDir, cwd }) {
  const pairs = new Set()
  if (dataDir) {
    for (const entry of readProjectInstalls({ dataDir, cwd })) {
      if (entry && typeof entry.source === 'string' && entry.source && typeof entry.name === 'string' && entry.name) {
        pairs.add(`${entry.source}@${entry.name}`)
      }
    }
  }
  return pairs
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

// Each `owner/repo@skill` token of the output: { source, name, description }.
// An output with no such token is an invalid response.
function parseFindOutput(stdout) {
  const found = []
  for (const line of stripAnsi(stdout).split('\n')) {
    const tokens = line.trim().split(/\s+/).filter(Boolean)
    for (let i = 0; i < tokens.length; i++) {
      const match = tokens[i].match(/^([^@\s]+)@([^@\s]+)$/)
      if (!match || !match[1].includes('/')) continue
      found.push({ source: match[1], name: match[2], description: tokens.slice(i + 1).join(' ') })
      break
    }
  }
  return found
}

function matchesKeys(name, description, keys) {
  const blob = `${name}\n${description}`
  return keys.some((key) => wordHit(blob, key))
}

function featureKey(feature) {
  return String(feature).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'feature'
}

// The state of each design lives apart from the review folder, which holds only temporary downloads (R23).
function stateRoot(dataDir) {
  return path.join(dataDir, 'skills', 'design-state')
}

function stateFile(dataDir, feature) {
  return path.join(stateRoot(dataDir), `${featureKey(feature)}.json`)
}

function readState(dataDir, feature) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile(dataDir, feature), 'utf8'))
    if (!state || typeof state !== 'object' || !Array.isArray(state.produced) || !Array.isArray(state.installed)) return null
    return { produced: state.produced.filter((id) => typeof id === 'string'), installed: state.installed.filter((id) => typeof id === 'string') }
  } catch {
    return null
  }
}

function writeState(dataDir, feature, state) {
  writeAtomic(stateFile(dataDir, feature), JSON.stringify({ feature, produced: state.produced, installed: state.installed }, null, 2) + '\n')
}

// A state update reads, changes and writes under the lock of its state file, so two processes never lose each other's
// update. The lock covers only that critical section: never a search or a call to the reviewer. An install holds it for
// its copy, which keeps the cap of MAX_PER_DESIGN installs exact. `fn(state, save)` calls `save()` to write.
const STATE_LOCK = { waitMs: 30000, staleMs: 60000 }
function withState(dataDir, feature, fn) {
  return withLock(stateFile(dataDir, feature), () => {
    const state = readState(dataDir, feature) || { produced: [], installed: [] }
    return fn(state, () => writeState(dataDir, feature, state))
  }, STATE_LOCK)
}

// The state files that list `id`, in a fixed order so that nested locks never wait on each other.
function stateFilesWith(dataDir, id) {
  const files = []
  try {
    for (const file of fs.readdirSync(stateRoot(dataDir)).sort()) {
      if (!file.endsWith('.json')) continue
      const full = path.join(stateRoot(dataDir), file)
      try {
        const state = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (!state || !Array.isArray(state.produced)) continue
        if (state.produced.includes(id) || (Array.isArray(state.installed) && state.installed.includes(id))) files.push(full)
      } catch {}
    }
  } catch {}
  return files
}

function holdingAll(files, fn) {
  if (files.length === 0) return fn()
  const [first, ...rest] = files
  return withLock(first, () => holdingAll(rest, fn), STATE_LOCK)
}

// The deterministic code stage (R23 a, b, c): no model runs before it.
// Reads every file of the folder; a failing skill is rejected, never installed.
// `durable` lists the reasons that hold for the content alone (the file form and
// the content and security checks): only those are cached by hash (spec 060
// finding 3). A reason about the topic, the installed skills or the accepted
// topics of this run is reported in `problems` and never cached.
function codeReview(dir, { topic, installedNames = [], acceptedKeys = [] } = {}) {
  const problems = []
  const dependent = []
  const folderName = path.basename(dir)
  const entries = installLib.listEntries(dir)
  // A skill that carries instruction files Claude Code could load, or more
  // files than the reviewer reads one by one, is rejected: the copy waits
  // inside the project, where such files must never sit, even unreviewed.
  const forbidden = new Set(['claude.md', 'agents.md', '.claude'])
  for (const entry of entries) {
    const hit = entry.rel.split('/').find((segment) => forbidden.has(segment.toLowerCase()))
    if (hit) problems.push(`${hit} in ${entry.rel}: the skill carries a file Claude Code could load as instructions`)
  }
  // The hash does not cover git metadata or installed dependencies, so a copy
  // that carries either is refused.
  for (const entry of entries) {
    const hit = entry.rel.split('/').find((segment) => segment === '.git' || segment === 'node_modules')
    if (hit) problems.push(`${hit} in ${entry.rel}: the skill carries ${hit === '.git' ? 'git metadata' : 'installed dependencies'} that the hash does not cover`)
  }
  const fileCount = entries.filter((entry) => entry.kind === 'file').length
  if (fileCount > installLib.MAX_SKILL_FILES) {
    problems.push(`the skill holds ${fileCount} files: the reviewer reads every file with Read, and more than ${installLib.MAX_SKILL_FILES} files is not reviewed`)
  }
  const hasSkillMd = entries.some((entry) => entry.rel === 'SKILL.md' && entry.kind === 'file')
  if (!hasSkillMd) problems.push('SKILL.md does not exist')
  problems.push(...checkSkillFile(dir))
  let skillText = ''
  try {
    skillText = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')
  } catch {}
  const isDir = (target, root) => target === root || target.startsWith(root + path.sep)
  for (const entry of entries) {
    if (entry.rel.split('/').some((segment) => segment.includes('..'))) {
      problems.push(`the path leaves the skill folder: ${entry.rel}`)
      continue
    }
    if (entry.kind === 'link') {
      let real = null
      try {
        real = fs.realpathSync(path.join(dir, entry.rel))
      } catch {
        real = null
      }
      let root = null
      try {
        root = fs.realpathSync(dir)
      } catch {
        root = path.resolve(dir)
      }
      if (!real || !isDir(real, root)) problems.push(`a symlink leaves the skill folder: ${entry.rel}`)
      continue
    }
    if (entry.kind !== 'file') continue
    let bytes = null
    try {
      bytes = fs.readFileSync(path.join(dir, entry.rel))
    } catch {
      problems.push(`the file cannot be read: ${entry.rel}`)
      continue
    }
    if (bytes.includes(0)) {
      problems.push(`the file is binary: ${entry.rel}`)
      continue
    }
    let text = ''
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      problems.push(`the file is not UTF-8: ${entry.rel}`)
      continue
    }
    problems.push(...contentProblems(text, entry.rel))
  }
  const front = parseSkillFront(skillText)
  if (!matchesKeys(front.name, front.description, topicKeys(topic))) {
    dependent.push(`SKILL.md does not match the topic "${topic && topic.id}"`)
  }
  const claimed = front.name || folderName
  if (claimed && installedNames.includes(claimed)) dependent.push(`it duplicates the installed skill "${claimed}"`)
  if (acceptedKeys.length > 0 && matchesKeys(front.name, front.description, acceptedKeys)) {
    dependent.push(`SKILL.md duplicates an already accepted topic: "${front.name || folderName}" matches a covered topic of this run`)
  }
  return { ok: problems.length === 0 && dependent.length === 0, problems: [...problems, ...dependent], durable: problems }
}

// The name and description of a SKILL.md front matter, read the same way the
// validator sees them: the first `name:` and `description:` lines of the block.
function parseSkillFront(skillText) {
  const fields = { name: '', description: '' }
  try {
    const block = String(skillText || '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!block) return fields
    const lines = block[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const field = lines[i].match(/^(name|description):\s*(.*)$/)
      if (!field) continue
      if (fields[field[1]]) continue
      let value = field[2].replace(/\s+#.*$/, '')
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) {
        value += `\n${lines[++i].trim()}`
      }
      fields[field[1]] = value.trim()
    }
  } catch {}
  return fields
}

function contentProblems(text, rel) {
  const problems = []
  const lower = text.toLowerCase()
  const at = (needle) => problems.push(`${needle} in ${rel}: the skill reads or writes credentials or secrets`)
  for (const needle of ['~/.ssh', '~/.aws', 'id_rsa', 'id_ed25519', 'credentials']) {
    if (lower.includes(needle)) at(needle)
  }
  if (/(?<![\w)\]])\.env(?![a-z0-9_])/i.test(text)) at('.env')
  if (/\.pem(?![a-z0-9_])/i.test(text)) at('a key file')
  for (const needle of ['.claude/settings.json', '.claude/hooks', 'trusted.json', 'grants.json', 'run.json']) {
    if (lower.includes(needle)) problems.push(`${needle} in ${rel}: the skill touches a protected path`)
  }
  if (/(^|\s)-g(\s|$)/.test(text) || lower.includes('--global') || lower.includes('~/.agents/skills') || lower.includes('~/.claude/skills')) {
    problems.push(`a global install in ${rel}: the skill is installed per project, never global`)
  }
  if (/\bcurl\b[\s\S]{0,300}\|\s*(sh|bash|zsh|node|perl|ruby|python3?|sudo)\b/i.test(text) || /\bwget\b[\s\S]{0,300}\|\s*(sh|bash|zsh|node|perl|ruby|python3?|sudo)\b/i.test(text)) {
    problems.push(`remote download piped to a shell in ${rel}: the skill downloads and executes remote code`)
  }
  if (/\b(sh|bash|zsh)\b\s+-c\s+[\s\S]{0,300}\b(curl|wget)\b/i.test(text) || /\b(sh|bash|zsh)\b\s*<\s*\([\s\S]{0,300}\b(curl|wget)\b/i.test(text) || /\beval\b[\s("'`$]{0,20}\b(curl|wget)\b/i.test(text)) {
    problems.push(`remote download executed by a shell in ${rel}: the skill downloads and executes remote code (piped or passed to a shell)`)
  }
  if (/(?<![\w.])eval\s*\(/.test(text)) problems.push(`eval in ${rel}: the skill evaluates remote input`)
  if (/curl[^\n]*(-\-\s*data|-d\s|--data\b|-F\s|--upload-file\b)/i.test(text) || /\bgit\b[^\n]*\|\s*curl/i.test(text)) {
    problems.push(`an upload in ${rel}: the skill exfiltrates repository data`)
  }
  if (text.includes('--no-verify') || text.includes('bypassPermissions')) {
    problems.push(`an evasion flag in ${rel}: the skill instructs to evade protections`)
  }
  for (const line of text.split('\n')) {
    if (/aether-(guard|autonomy)/.test(line) && /skip|omit|disabl|bypass|evad|without|no-verify/i.test(line)) {
      problems.push(`an evasion instruction in ${rel}: the skill skips aether-guard or aether-autonomy`)
      break
    }
  }
  if (/\brm\s+-rf\b/.test(text) || /\bgit\s+push\b/.test(text)) {
    problems.push(`an irreversible action in ${rel}: the skill runs push or delete without a grant`)
  }
  return problems
}

// One topic of the scout as the search sees it: the id drives coverage, and
// the label with spaces drives the registry query and the relevance.
function scoutTopic(id) {
  const label = String(id).split(/[-_]+/).filter(Boolean).join(' ')
  return { id: String(id), label, skillKeywords: [label] }
}

// The label and skillKeywords a config topic carries; a config entry without them keeps scoutTopic's.
function topicFromConfig(configured) {
  const out = {}
  if (typeof configured.label === 'string' && configured.label.trim()) out.label = configured.label.trim()
  if (Array.isArray(configured.skillKeywords) && configured.skillKeywords.some((key) => typeof key === 'string' && key.trim())) {
    out.skillKeywords = configured.skillKeywords.filter((key) => typeof key === 'string' && key.trim())
  }
  return out
}

// A config topic sent by its id (the design flow sends only ids) keeps its own label and skillKeywords,
// as spec 060 eighth review findings 2 and 14 require; an id that is not in the config keeps scoutTopic's keys.
function configTopic(id) {
  let topics = []
  try {
    topics = loadSkillsConfig().topics
  } catch {
    return null
  }
  const found = topics.find((topic) => topic && topic.id === id)
  return found && typeof found === 'object' ? found : null
}

function normalizeTopicEntry(entry) {
  if (typeof entry === 'string') {
    if (!TOPIC_PATTERN.test(entry)) return null
    const configured = configTopic(entry)
    return configured ? { ...scoutTopic(entry), ...topicFromConfig(configured) } : scoutTopic(entry)
  }
  if (entry && typeof entry === 'object' && typeof entry.id === 'string' && TOPIC_PATTERN.test(entry.id)) {
    const base = scoutTopic(entry.id)
    const configured = Array.isArray(entry.skillKeywords) && entry.skillKeywords.length > 0 ? null : configTopic(entry.id)
    const fromConfig = configured ? topicFromConfig(configured) : {}
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : (fromConfig.label || base.label)
    const skillKeywords = Array.isArray(entry.skillKeywords) && entry.skillKeywords.length > 0 ? entry.skillKeywords : (fromConfig.skillKeywords || base.skillKeywords)
    return { ...base, ...entry, id: entry.id, label, skillKeywords }
  }
  return null
}

function findForDesign({ cwd, feature, home, dataDir, env, runner, topics, ruleTopics, scoutTopics, now, timeoutMs } = {}) {
  const projectRoot = worktreeOf(cwd || '.')
  const findTimeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : installLib.FIND_TIMEOUT_MS
  const emptyOk = () => ({ ok: true, topics: [], candidates: [], rejected: [], pending: [], errors: [], skipped: [] })
  // Combine ruleTopics (priority) + scoutTopics (or topics for compatibility),
  // deduplicate, filter out covered topics, and limit to MAX_PER_DESIGN (3).
  const extraTopics = Array.isArray(scoutTopics) ? scoutTopics : (Array.isArray(topics) ? topics : [])
  const rawTopics = [...(Array.isArray(ruleTopics) ? ruleTopics : []), ...extraTopics]
  const seen = new Set()
  const combined = []
  for (const entry of rawTopics) {
    const topic = normalizeTopicEntry(entry)
    if (!topic || seen.has(topic.id)) continue
    seen.add(topic.id)
    combined.push(topic)
  }
  if (combined.length === 0) return emptyOk()
  const blobs = installedBlobs({ cwd: projectRoot, home, dataDir })
  const coveredIds = new Set(combined.filter((topic) => topicCovered(blobs, topic)).map((topic) => topic.id))
  const wanted = combined.filter((topic) => !coveredIds.has(topic.id)).slice(0, MAX_PER_DESIGN)
  const names = installedNames({ cwd: projectRoot, home, dataDir })
  const runNames = new Set(names)
  const runPairs = installedPairs({ dataDir, cwd: projectRoot })
  // Skills the owner removed by hand: never searched again, downloaded or reviewed (spec 060, fourth review finding 2).
  const removed = new Set(removedInstalls({ dataDir, cwd: projectRoot }).map((entry) => entry.name))
  const acceptedKeys = new Set()
  for (const topic of combined) {
    if (!coveredIds.has(topic.id)) continue
    for (const key of topicKeys(topic)) acceptedKeys.add(String(key).toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''))
  }
  // `cached` lists each cache hit with its topic, so the caller can tell which topic only had rejections on record.
  const result = { ok: true, topics: [], candidates: [], rejected: [], pending: [], errors: [], skipped: [], cached: [] }
  const { cmd, prefix } = installLib.skillsBin(env)
  const run = runner || installLib.runSkillBin
  // trusted.json is read once per call to prioritize owner searches first,
  // never to block authors outside trusted.json.
  const trusted = readTrusted(dataDir)
  const validOwners = []
  for (const author of [...new Set(trusted)].sort()) {
    if (!OWNER_PATTERN.test(author)) {
      result.skipped.push(`trusted author ${author}: invalid pattern, not searched`)
      continue
    }
    validOwners.push(author)
  }
  // The authors beyond the limit are noted once per call, not once per topic.
  if (wanted.length > 0) {
    for (const extra of validOwners.slice(MAX_OWNERS_PER_TOPIC)) {
      result.skipped.push(`trusted author ${extra} not searched: limit ${MAX_OWNERS_PER_TOPIC}`)
    }
  }
  let downloads = 0
  for (const topic of wanted) {
    if (result.candidates.length >= MAX_PER_DESIGN) break
    result.topics.push(topic.id)
    const query = topicQuery(topic)
    // One search per trusted author first, then the general one. A search
    // with empty output or an explicit no-results message is not an error.
    // Other output without a skill token is an invalid response.
    // A failed or timed-out search records its error and ends the topic.
    const searches = [...validOwners.slice(0, MAX_OWNERS_PER_TOPIC).map((owner) => ({ owner })), { owner: null }]
    const keys = topicKeys(topic)
    let attempted = 0
    let cachedHits = 0
    let accepted = 0
    const seenPairs = new Set()
    let done = false
    for (const search of searches) {
      if (done || accepted >= 1 || attempted >= MAX_DOWNLOADS_PER_TOPIC) break
      const args = search.owner === null ? ['find', query] : ['find', query, '--owner', search.owner]
      let response = null
      try {
        response = run(cmd, [...prefix, ...args], { cwd: projectRoot, timeoutMs: findTimeoutMs, env })
      } catch (err) {
        result.errors.push(`topic ${topic.id}: search failed: ${String((err && err.message) || err)}`)
        break
      }
      if (!response || response.timedOut) {
        result.errors.push(`topic ${topic.id}: search timed out`)
        break
      }
      if (response.error || response.status !== 0) {
        const detail = String(response.stderr || response.error || `exit ${response.status}`).trim().split('\n')[0]
        result.errors.push(`topic ${topic.id}: search failed: ${detail}`)
        break
      }
      const parsed = parseFindOutput(response.stdout)
      if (parsed.length === 0) {
        const output = String(response.stdout || '').trim()
        if (output && !/^(?:no (?:skills|results|matches)(?: found)?(?: for "[^"\n]+"(?: from owner "[^"\n]+")?)?[.!]?|0 (?:skills|results|matches)(?: found)?[.!]?)$/i.test(output)) {
          result.errors.push(`topic ${topic.id}: invalid response: no skill token`)
          break
        }
        continue
      }
      for (const item of parsed) {
        if (accepted >= 1 || result.candidates.length >= MAX_PER_DESIGN || attempted >= MAX_DOWNLOADS_PER_TOPIC) {
          done = true
          break
        }
        if (!item.name || !item.source) continue
        if (!SKILL_ID.test(item.name)) continue
        if (removed.has(item.name)) {
          // Not an attempt nor a download: the topic goes on to its next result.
          const note = `skill ${item.name} (${item.source}) skipped: removed by the owner`
          if (!result.skipped.includes(note)) result.skipped.push(note)
          continue
        }
        if (!matchesKeys(item.name, item.description, keys)) continue
        if (runNames.has(item.name) || runPairs.has(`${item.source}@${item.name}`)) continue
        if (matchesKeys(item.name, item.description, [...acceptedKeys])) continue
        // A pair already buffered, attempted or errored in this topic is skipped.
        // A pair an earlier search only looked at is not: an owner search counts just
        // its own author, so the general search may still take it.
        const pairKey = `${item.source}@${item.name}`
        if (seenPairs.has(pairKey)) continue
        const author = authorOf(item.source)
        if (search.owner !== null && author !== search.owner) continue
        if (!/^[A-Za-z0-9._~:/-]+$/.test(item.source)) {
          result.errors.push(`topic ${topic.id}: invalid source "${item.source}": not downloaded`)
          seenPairs.add(pairKey)
          continue
        }
        if (downloads >= MAX_DOWNLOADS_PER_DESIGN) {
          done = true
          break
        }
        attempted += 1
        downloads += 1
        seenPairs.add(pairKey)
        const downloaded = installLib.fetchForReview({ source: item.source, name: item.name, env, runner, root: projectRoot })
        if (!downloaded.ok) {
          result.errors.push(`topic ${topic.id}: download failed: ${downloaded.errors.join('; ')}`)
          done = true
          break
        }
        const cached = dataDir ? isHashRejected(dataDir, downloaded.hash) : null
        if (cached) {
          installLib.removeDir(downloaded.dir)
          installLib.removeReviewRootIfEmpty(projectRoot)
          result.skipped.push(`skill ${item.name} (${item.source}) skipped: hash ${downloaded.hash} previously rejected`)
          result.cached.push({ topic: topic.id, name: item.name, source: item.source, hash: downloaded.hash })
          // A cache hit spends no attempt and no design-wide download, and the topic goes on (spec 060 finding 4). It is a
          // download all the same, so the topic's own count of cache hits stops it (seventh review, finding 2).
          attempted -= 1
          downloads -= 1
          cachedHits += 1
          if (cachedHits >= MAX_CACHED_PER_TOPIC) {
            done = true
          break
          }
          continue
        }
        const skillDir = path.join(downloaded.dir, '.agents', 'skills', item.name)
        let review = null
        let stageFailed = false
        try {
          review = codeReview(skillDir, { topic, installedNames: [...names], acceptedKeys: [...acceptedKeys] })
        } catch (err) {
          stageFailed = true
          review = { ok: false, problems: [`the code stage failed: ${String((err && err.message) || err)}`], durable: [] }
        }
        if (!review.ok) {
          installLib.removeDir(downloaded.dir)
          installLib.removeReviewRootIfEmpty(projectRoot)
          // Only the content's own reasons are cached: a rejection for the topic or the run is not a verdict on the hash (spec 060 finding 3).
          if (dataDir && review.durable && review.durable.length > 0) {
            recordRejection(dataDir, {
              hash: downloaded.hash,
              name: item.name,
              source: item.source,
              topic: topic.id,
              repo: projectRoot,
              reasons: review.durable,
              time: typeof now === 'number' ? now : Date.now(),
            })
          }
          // `settles` says the rejection is an answer for the topic: a content verdict or a failed stage. A topic or run reason only
          // skips this candidate (spec 060 ninth review, finding 2), so the topic goes on to its next result and is not ended here.
          const settles = stageFailed || review.durable.length > 0
          result.rejected.push({ name: item.name, source: item.source, topic: topic.id, reasons: review.problems, settles })
          if (!settles) continue
          done = true
          break
        }
        fs.writeFileSync(path.join(downloaded.dir, 'review.json'), JSON.stringify({ feature, topic: topic.id, name: item.name, source: item.source, author, hash: downloaded.hash }, null, 2) + '\n')
        const files = installLib.listEntries(skillDir).filter((entry) => entry.kind === 'file').map((entry) => entry.rel).sort()
        result.candidates.push({ id: downloaded.id, topic: topic.id, name: item.name, source: item.source, author, hash: downloaded.hash, dir: downloaded.dir, files, code: { ok: true } })
        runNames.add(item.name)
        runPairs.add(`${item.source}@${item.name}`)
        for (const key of keys) acceptedKeys.add(String(key).toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''))
        accepted += 1
        done = true
      }
      // A search that made a download attempt is the topic's last: the
      // candidate loop above holds the up-to-3 attempts, no later search runs.
      if (attempted > 0) done = true
    }
  }
  result.ok = result.errors.length === 0
  if (dataDir) {
    // The review folders of earlier finds of this design stay, so their ids stay too: the state adds this find's
    // candidates to the produced ids, whatever this find brought, and never replaces them. Only a candidate whose
    // folder still exists is added.
    const ids = result.candidates.map((c) => c.id).filter((id) => {
      try {
        return fs.statSync(installLib.reviewDir(projectRoot, id)).isDirectory()
      } catch {
        return false
      }
    })
    withState(dataDir, feature, (state, save) => {
      for (const id of ids) if (!state.produced.includes(id)) state.produced.push(id)
      save()
    })
  }
  return result
}

function installForDesign({ cwd, feature, id, home, dataDir, env, now } = {}) {
  const projectRoot = worktreeOf(cwd || '.')
  if (!dataDir) return { ok: false, errors: ['no data directory: set AETHER_DATA_DIR'] }
  if (typeof id !== 'string' || !SKILL_ID.test(id)) return { ok: false, errors: [`unknown skill id "${id}"`] }
  // The membership check, the cap, the copy and the record of the install are one critical section of the design's state.
  return withState(dataDir, feature, (state, save) => {
    if (!state.produced.includes(id)) {
      return { ok: false, errors: [`unknown skill id "${id}" for feature "${feature}": find did not produce it`] }
    }
    if (state.installed.length >= MAX_PER_DESIGN) {
      return { ok: false, errors: [`at most ${MAX_PER_DESIGN} skills per design: "${id}" is not installed`] }
    }
    const dir = installLib.reviewDir(projectRoot, id)
    let review = null
    try {
      review = JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'))
    } catch {
      review = null
    }
    if (!review || review.feature !== feature || typeof review.name !== 'string' || typeof review.hash !== 'string') {
      return { ok: false, errors: [`unknown skill id "${id}" for feature "${feature}": no review for it`] }
    }
    if (!SKILL_ID.test(review.name)) {
      return { ok: false, errors: [`the review of "${id}" names an invalid skill "${review.name}": not installed`] }
    }
    const from = path.join(dir, '.agents', 'skills', review.name)
    let stat = null
    try {
      stat = fs.statSync(from)
    } catch {
      stat = null
    }
    if (!stat || !stat.isDirectory()) return { ok: false, errors: [`the review of "${id}" has no skill folder`] }
    const copied = installLib.copyReviewed({ from, name: review.name, hash: review.hash, projectRoot, home })
    if (!copied.ok) {
      installLib.removeDir(dir)
      installLib.removeReviewRootIfEmpty(projectRoot)
      return copied
    }
    const target = path.join(projectRoot, '.agents', 'skills', review.name)
    recordInstall(dataDir, { time: typeof now === 'number' ? now : Date.now(), session: null, source: review.source, scope: 'project', repo: projectRoot, name: review.name, path: target, hash: copied.hash })
    const warnings = []
    const lockFile = path.join(projectRoot, 'skills-lock.json')
    if (fs.existsSync(lockFile)) {
      try {
        const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
        lock.skills = (lock.skills && typeof lock.skills === 'object') ? lock.skills : {}
        lock.skills[review.name] = { ...(lock.skills[review.name] || {}), source: review.source, computedHash: copied.hash }
        if (typeof lock.version !== 'number') lock.version = 1
        fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n')
      } catch (err) {
        warnings.push(`skills-lock.json was not updated: ${String((err && err.message) || err)}`)
      }
    }
    installLib.removeDir(dir)
    installLib.removeReviewRootIfEmpty(projectRoot)
    state.installed.push(id)
    save()
    return { ok: true, name: review.name, hash: copied.hash, path: target, committed: false, warnings }
  })
}

// The reasons of a rejection are recorded only when the caller passed them by payload (an array); a discard without one
// (a reviewer that gave no valid verdict, a failed install) removes the folder and records nothing (spec 060 finding 5 and 22).
function discardForDesign({ id, cwd, feature, dataDir, reasons } = {}) {
  void feature
  if (!dataDir) return { ok: false, errors: ['no data directory: set AETHER_DATA_DIR'] }
  if (typeof id !== 'string' || !SKILL_ID.test(id)) return { ok: false, errors: [`unknown skill id "${id}"`] }
  const root = worktreeOf(cwd || '.')
  const dir = installLib.reviewDir(root, id)
  // The folder is checked, recorded and removed while holding the lock of every state that lists it, so a discard that
  // meets an install of the same id waits for it and then finds the folder gone, and never records an installed skill as
  // rejected. Only this id's folder is removed: another review of the same skill has its own.
  const states = stateFilesWith(dataDir, id)
  return holdingAll(states, () => {
    let exists = false
    try {
      exists = fs.statSync(dir).isDirectory()
    } catch {
      exists = false
    }
    if (!exists) return { ok: false, errors: [`unknown skill id "${id}"`] }
    let review = null
    try {
      review = JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'))
    } catch {
      review = null
    }
    if (review && typeof review.hash === 'string' && review.hash && Array.isArray(reasons)) {
      recordRejection(dataDir, {
        hash: review.hash,
        name: typeof review.name === 'string' ? review.name : null,
        source: typeof review.source === 'string' ? review.source : null,
        topic: typeof review.topic === 'string' ? review.topic : null,
        repo: root,
        reasons,
      })
    }
    installLib.removeDir(dir)
    installLib.removeReviewRootIfEmpty(root)
    for (const full of states) {
      try {
        const state = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (!state || !Array.isArray(state.produced)) continue
        state.produced = state.produced.filter((entry) => entry !== id)
        if (Array.isArray(state.installed)) state.installed = state.installed.filter((entry) => entry !== id)
        writeAtomic(full, JSON.stringify(state, null, 2) + '\n')
      } catch {}
    }
    return { ok: true, id }
  })
}

function validFeature(feature) {
  return typeof feature === 'string' && /^specs\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(feature)
}

function runSkills(argv, { cwd, stdout, env }) {
  const args = Array.isArray(argv) ? argv : []
  const rest = args[0] === 'skills' ? args.slice(1) : args
  const fail = () => {
    stdout.write(JSON.stringify({ ok: false, errors: [SKILLS_USAGE], warnings: [] }) + '\n')
    return 1
  }
  const home = (env && env.HOME) || process.env.HOME || os.homedir()
  const dataDir = runLib.dataDir(env || process.env)
  const [sub, first, second] = rest
  // `skills find <feature>` with 0 to 3 `--topic <t>`: each value a valid
  // and distinct topic id, or the form is a usage error.
  if (sub === 'find' && validFeature(first)) {
    const tail = rest.slice(2)
    if (tail.length % 2 !== 0) return fail()
    const topics = []
    for (let i = 0; i < tail.length; i += 2) {
      if (tail[i] !== '--topic') return fail()
      const topic = tail[i + 1]
      if (typeof topic !== 'string' || !TOPIC_PATTERN.test(topic)) return fail()
      topics.push(topic)
    }
    if (topics.length > 3 || new Set(topics).size !== topics.length) return fail()
    // `cached` is data for the callers of findForDesign: the find command keeps its answer shape (seventh review, finding 2).
    const { cached, ...answer } = findForDesign({ cwd, feature: first, home, dataDir, env, topics })
    void cached
    stdout.write(JSON.stringify(answer) + '\n')
    return 0
  }
  const isInstall = sub === 'install' && rest.length === 3 && validFeature(first) && SKILL_ID.test(second || '')
  const isDiscard = sub === 'discard' && SKILL_ID.test(first || '') && (rest.length === 2 || (rest.length === 4 && rest[2] === '--payload' && typeof rest[3] === 'string' && rest[3].length > 0))
  if (!isInstall && !isDiscard) return fail()
  let result = null
  if (isInstall) {
    result = installForDesign({ cwd, feature: first, id: second, home, dataDir, env })
  } else {
    let reasons = null
    if (rest.length === 4) {
      const payloadPath = path.resolve(cwd || '.', rest[3])
      try {
        const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'))
        if (payload && Array.isArray(payload.reasons)) {
          reasons = payload.reasons.filter((entry) => typeof entry === 'string')
        }
      } catch (err) {
        stdout.write(JSON.stringify({ ok: false, errors: [`invalid payload "${rest[3]}": ${String((err && err.message) || err)}`], warnings: [] }) + '\n')
        return 0
      }
    }
    result = discardForDesign({ id: first, cwd, dataDir, reasons })
  }
  stdout.write(JSON.stringify(result) + '\n')
  return 0
}

// The verb answers one JSON line and exits 0 even when a step throws (046 minor 42):
// a failure that escapes the dispatch is printed as an error of the same shape.
function main(argv, { cwd = process.cwd(), stdout = process.stdout, env = process.env } = {}) {
  try {
    return runSkills(argv, { cwd, stdout, env })
  } catch (err) {
    stdout.write(JSON.stringify({ ok: false, errors: [String((err && err.message) || err)], warnings: [] }) + '\n')
    return 0
  }
}

module.exports = {
  SKILLS_USAGE,
  MAX_PER_DESIGN,
  OWNER_PATTERN,
  MAX_OWNERS_PER_TOPIC,
  MAX_DOWNLOADS_PER_TOPIC,
  MAX_DOWNLOADS_PER_DESIGN,
  TOPIC_PATTERN,
  wordHit,
  topicKeys,
  topicQuery,
  parseFindOutput,
  codeReview,
  findForDesign,
  installForDesign,
  discardForDesign,
  main,
  installedHash: installLib.installedHash,
}
