'use strict'

// PreToolUse decisions and irreversible command classification for Aether sessions.
// Protects specs, plans, tasks (specs/NNN-<topic>/), the constitution (.specify/memory/constitution.md),
// and the intent card (specs/NNN-<topic>/intent.md). Protection of docs/superpowers/specs/ and
// docs/superpowers/plans/ stays in force even though that folder is not in the tree.
// Records irreversible Bash commands across the classes: merge-main, push, publish, deploy, delete,
// credentials, and skill-install (spec 030 R25 R30). The delete class also holds the removals and renames that
// aether:tidy orders, and a Write that empties CLAUDE.md or AGENTS.md (spec 030 R38). The paid-call class is in
// CLASSES of autonomy.js, but the guard does not detect it; it is only granted and checked with aether-autonomy.
// Redacts secret values from logged commands. Refuses writes to Aether skills, downloaded skills (spec 030 R23),
// trusted.json (spec 030 R47), and Claude Code's settings and hooks (spec 030 R21), and confines the
// Examiner to .aether/exam/ (and the old .aether-exam/).
// Family: none.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
// The Bash parser lives in bash-parse.js; guard.js requires and re-exports its
// four public functions, and uses its shared readers to classify segments.
const {
  commandSegments,
  dropWrappers,
  nameOf,
  redirectTargets,
  wrapperWrites,
  segmentsOf,
  scriptOf,
  shellReadsStdin,
  skipOptions,
  SHELLS,
  MAX_NESTING,
} = require('./bash-parse.js')
const { isObject } = require('./common.js')
const { dataDir: getDataDir, sharedDir: getSharedDir } = require('./run.js')
const { classifySkillPath, copyAdvice, installClass, trustedFile } = require('./skill-rules.js')
const { classifyClaudePath } = require('./tree-paths.js')
const { OLD_CLI_NAMES, OLD_CLI_PATTERNS } = require('./tidy-detect.js')

const CHECKED_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const PROTECTED = [
  /(^|\/)docs\/superpowers\/(specs|plans)\//,
  /(^|\/)specs\/\d{3}-[^/]+\/(spec|plan|tasks)\.md$/,
  /(^|\/)\.specify\/memory\/constitution\.md$/,
]
const AUTONOMY_PROTECTED = /(^|\/)\.aether\/autonomy\/(grants\.json|[^/]+\/(run|awake)\.json)$/
const AUTONOMY_DOC = /(^|\/)\.aether\/autonomy\/[^/]+\/(diary|brief)\.md$/
const LEAD = 'aether:lead'
const WRITER = 'aether:writer'
const EXAMINER = 'aether:examiner'
const EXAM_PATH = /(^|\/)(\.aether-exam|\.aether\/exam)\//
// Claude Code's settings and hooks by their text alone (spec 030 R21). Used only when git cannot classify the path.
const CLAUDE_CONFIG_TEXT = /(^|\/)\.claude\/(settings\.json|settings\.local\.json|hooks(\/|$))/
const INTENT_CARD = /(^|\/)specs\/\d{3}-[^/]+\/intent\.md$/

// decide(input, env = process.env) gives null to allow, or { reason } to deny.
function decide(input, env = process.env) {
  if (!isObject(input) || !CHECKED_TOOLS.has(input.tool_name) || !isObject(input.tool_input)) return null

  const target = input.tool_name === 'NotebookEdit' ? input.tool_input.notebook_path : input.tool_input.file_path
  if (typeof target !== 'string') return null

  const base = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd()
  const resolved = path.resolve(base, target)
  const normalized = resolved.split(path.sep).join('/')

  if (AUTONOMY_PROTECTED.test(normalized)) {
    return {
      reason: `Aether's autonomy registry and run states are written only by aether-autonomy. Use \`aether-autonomy\` (grant, revoke, start, spend, end) instead of editing ${resolved}.`,
    }
  }

  // A Write that empties CLAUDE.md or AGENTS.md is a delete (spec 030 R38). A refusal ends it; otherwise the
  // checks below still apply to the write.
  if (emptiesTidyFile(input)) {
    const refused = recordAndDecide([{ cls: 'delete', command: `Write ${target}` }], { cwd: base, session: input.session_id, env })
    if (refused) return refused
  }

  if (isTrustedTarget(target, base, env)) {
    return {
      reason: `The list of trusted skill authors is written only by aether-autonomy trust. Use \`aether-autonomy trust\` instead of editing ${resolved}.`,
    }
  }

  if (isClaudeConfigTarget(target, base, normalized)) {
    return {
      reason: `In Aether mode no agent writes Claude Code's settings or hooks (${target}).`,
    }
  }

  // The Examiner's exam must stay out of the repository and of the swarm's sight, so it writes nothing else.
  if (input.agent_type === EXAMINER && !EXAM_PATH.test(normalized)) {
    return {
      reason: `In Aether mode the Examiner writes only its exam, under .aether/exam/ at the repository root. Write ${path.basename(resolved)} there instead of ${resolved}.`,
    }
  }

  // The owner's own words in the intent card are the Lead's to write, and no one else's.
  if (INTENT_CARD.test(normalized)) {
    if (isLeadOrMainSession(input)) return null
    return {
      reason: `In Aether mode only the Lead writes the intent card (intent.md): it holds the owner's own words. Hand a change to the Lead instead of editing ${resolved} yourself.`,
    }
  }

  const home = (env && env.HOME) || os.homedir()
  const dataDir = getDataDir(env)
  let skillInfo = null
  try {
    skillInfo = classifySkillPath(target, { cwd: base, home, dataDir })
  } catch {
    skillInfo = ownerSkillByText(normalized, home)
  }
  if (skillInfo) {
    if ((skillInfo.type === 'aether' || skillInfo.type === 'downloaded') && !skillInfo.editable) {
      return { reason: copyAdvice(skillInfo) }
    }
    if (skillInfo.grant) {
      const items = [{ cls: skillInfo.grant, command: `Write ${target}` }]
      return recordAndDecide(items, { cwd: base, session: input.session_id, env })
    }
    return null
  }

  if (!PROTECTED.some((re) => re.test(normalized))) return null
  if (mayWriteDocs(input)) return null

  return {
    reason: `In Aether mode only the Lead and the Writer write specs, plans and tasks. Hand this change to the Lead, or to the aether:writer agent, instead of editing ${resolved} yourself.`,
  }
}

// Whether a target path names the trusted skill authors file (spec 030 R47).
function isTrustedTarget(str, cwd, env = process.env) {
  if (typeof str !== 'string' || !str) return false
  const clean = str.replace(/^['"]|['"]$/g, '').trim()
  if (!/(^|[^A-Za-z0-9_.-])trusted\.json(?![A-Za-z0-9_.-])/.test(clean)) return false
  const dataDir = getDataDir(env)
  const expected = dataDir ? path.resolve(trustedFile(dataDir)) : null
  const expectedShared = path.resolve(trustedFile(getSharedDir(env)))
  const base = cwd || process.cwd()
  const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(base, clean)
  if ((expected && resolved === expected) || resolved === expectedShared) return true
  const normalized = resolved.split(path.sep).join('/')
  // The autonomy folder's trusted.json is a run state too (spec 054 R1), and so is the skills folder's.
  return /(^|\/)skills\/trusted\.json$/.test(normalized) || /(^|\/)\.aether\/autonomy\/(?:[^/]+\/)?trusted\.json$/.test(normalized)
}

// Whether a file-tool target is Claude Code's settings or hooks (spec 030 R21). classifyClaudePath throws on a
// broken repository or an ELOOP path. Then the text decides: a path that names the settings or the hooks stays
// refused, so an unreadable repository cannot open them, and any other path passes, so ordinary writes still work.
function isClaudeConfigTarget(target, base, normalized) {
  try {
    const claude = classifyClaudePath(target, { cwd: base })
    return Boolean(claude && claude.kind === 'config')
  } catch {
    return CLAUDE_CONFIG_TEXT.test(normalized)
  }
}

// The owner's skill for a path that classifySkillPath cannot resolve (it throws on ELOOP and EACCES), judged by its
// text as isClaudeConfigTarget judges the settings: a path under the home folder's .agents/skills or .claude/skills
// is an owner's skill that waits for the owner (spec 030 R30). Any other path is no skill here, so it passes.
function ownerSkillByText(normalized, home) {
  const homeFolder = home.split(path.sep).join('/').replace(/\/+$/, '')
  const owned = ['.agents', '.claude'].some((dir) => normalized.startsWith(`${homeFolder}/${dir}/skills/`))
  return owned ? { type: 'owner', editable: true, grant: 'skill-install' } : null
}

// The main session's hook input names no agent. An input that names one, by agent_id or agent_type,
// may write only when its agent_type is the Lead's or the Writer's.
function mayWriteDocs(input) {
  return input.agent_type === WRITER || isLeadOrMainSession(input)
}

// The Lead, or the main session: an input that names no agent at all.
function isLeadOrMainSession(input) {
  if (input.agent_type === LEAD) return true
  return isBlank(input.agent_id) && isBlank(input.agent_type)
}

function isBlank(value) {
  return value === undefined || value === null || value === ''
}

// The Bash classes. A segment is in a class when its words start with one of these subcommands.
// A plain git merge is merge-main only when it lands on main or master: see landsOnMain.
const SUBCOMMANDS = [
  ['merge-main', ['gh pr merge']],
  [
    'publish',
    [
      'npm publish',
      'pnpm publish',
      'yarn publish',
      'yarn npm publish',
      'cargo publish',
      'twine upload',
      'gem push',
      'docker push',
      'gh release create',
    ],
  ],
  [
    'deploy',
    [
      'kubectl apply',
      'kubectl delete',
      'terraform apply',
      'terraform destroy',
      'helm install',
      'helm upgrade',
      'fly deploy',
      'flyctl deploy',
      'firebase deploy',
      'serverless deploy',
      'sls deploy',
      'gcloud app deploy',
      'gcloud run deploy',
    ],
  ],
  [
    'credentials',
    [
      'gh auth login',
      'gh auth refresh',
      'gh auth token',
      'gh secret set',
      'gh secret delete',
      'npm token create',
      'aws configure',
      'aws iam create-access-key',
    ],
  ],
]

// A dry run of a publish or a deploy changes nothing, so it is not irreversible.
const DRY_RUN_CLASSES = new Set(['publish', 'deploy'])

// The subcommands that also depend on the arguments after them.
const WITH_ARGS = [
  // A dry run changes nothing, so it is not a push.
  ['push', 'git push', (args) => !args.includes('--dry-run') && !args.includes('-n')],
  ['deploy', 'netlify deploy', (args) => hasFlag(args, '', '--prod')],
  ['deploy', 'vercel', (args) => hasFlag(args, '', '--prod')],
  ['delete', 'git branch', (args) => hasFlag(args, 'D')],
  ['delete', 'git reset', (args) => hasFlag(args, '', '--hard')],
  ['delete', 'git clean', (args) => hasFlag(args, 'f', '--force')],
  ['delete', 'rm', isForcedRemoval],
]

const SHORT_FLAGS = /^-[A-Za-z]+$/
// Targets that reach the root, the home directory, a parent or the current directory, and nothing deeper:
// "/", an absolute path with one component, "~" or $HOME with at most one component below it, only ".."
// components, and "." or "*". Each may end in "/" or "/*".
const RISKY_TARGET = /^(\/\*?|\/[^/]+(\/|\/\*)?|(~|\$HOME|\$\{HOME\})(\/|\/\*|\/[^/]+(\/|\/\*)?)?|\.\.(\/\.\.)*(\/|\/\*)?|\.(\/\*?)?|\*)$/

// The long flag, or a short-flag cluster such as -rf that holds one of the letters.
function hasFlag(args, letters, long = null) {
  return args.some((a) => a === long || (SHORT_FLAGS.test(a) && [...letters].some((letter) => a.includes(letter))))
}

function isForcedRemoval(args) {
  if (!hasFlag(args, 'rR', '--recursive') || !hasFlag(args, 'f', '--force')) return false
  return args.some((a) => !a.startsWith('-') && RISKY_TARGET.test(a))
}

// The words after `subcommand`, or null when the words do not start with it.
function argsAfter(words, subcommand) {
  const head = subcommand.split(' ')
  return head.every((word, i) => words[i] === word) ? words.slice(head.length) : null
}

// The options that take the next word as their value when they are written without "=". Every other
// word that starts with "-" is one option.
const GIT_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']

// git's options before the subcommand are dropped, so that git -C dir push reads as git push.
function dropGitOptions(words) {
  if (words[0] !== 'git') return words
  return ['git', ...words.slice(skipOptions(words, 1, GIT_VALUED))]
}

// Whether a class's command is a dry run, by its arguments: --dry-run, or --dry-run= with a value.
function isDryRun(cls, args) {
  return DRY_RUN_CLASSES.has(cls) && args.some((a) => a === '--dry-run' || a.startsWith('--dry-run='))
}

// The class of the first subcommand that the words start with, with the words of that subcommand. A dry
// run does not match, and the search goes on.
function subcommandOf(words) {
  for (const [cls, subcommands] of SUBCOMMANDS) {
    for (const sub of subcommands) {
      const args = argsAfter(words, sub)
      if (args !== null && !isDryRun(cls, args)) return { cls, head: sub.split(' ') }
    }
  }
  for (const [cls, subcommand, test] of WITH_ARGS) {
    const args = argsAfter(words, subcommand)
    if (args !== null && test(args) && !isDryRun(cls, args)) return { cls, head: subcommand.split(' ') }
  }
  return null
}

// What a command line leaves, read segment by segment in order: here, the directory the next segment runs in
// (null when it is not known); branches, the branch that a git checkout or switch left current in each directory
// (a directory not in branches is read from git once, when a merge needs it); home, the folder that ~ and $HOME
// name; and targets, the tidy targets named so far (spec 030 R38, read by tidyTargetsIn).
function sequenceOf(cwd, home = null) {
  // dirUnknown: the line has moved the directory in a way that is not surely followed (pushd, popd, source, a cd
  // that may run in another shell or not at all) or has pointed git somewhere else (a GIT_ variable, a wrapper's
  // directory), so here no longer says where a git command acts (unsettlesDir). It only keeps a class.
  return { here: typeof cwd === 'string' && cwd !== '' ? path.resolve(cwd) : null, branches: new Map(), home, targets: [], dirUnknown: false }
}

// The word with a leading ~, $HOME or ${HOME} replaced by the home folder, when the home folder is known.
function expandHome(word, home) {
  return home ? word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home) : word
}

// The directory that dir names when run from base, or null when that cannot be told: "$" and "-" paths, "~" paths
// without a home folder, and a relative path with no base.
function resolveDir(base, dir, home = null) {
  const expanded = expandHome(dir, home)
  if (/^[-~$]/.test(expanded)) return null
  if (path.isAbsolute(expanded)) return expanded
  return base === null ? null : path.resolve(base, expanded)
}

// The directory a git command runs in: the cwd of the line, moved by each of its -C options in turn.
function gitDirOf(sequence, dirs) {
  return dirs.reduce((base, dir) => resolveDir(base, dir, sequence.home), sequence.here)
}

// The branch current in dir, or null when there is none: detached, not a repository, or not known.
function branchOf(sequence, dir) {
  if (!sequence.branches.has(dir)) {
    const { currentBranch } = require('./git.js')
    let branch = null
    try {
      branch = dir === null ? null : currentBranch(dir) || null
    } catch {
      branch = null
    }
    sequence.branches.set(dir, branch)
  }
  return sequence.branches.get(dir)
}

// Whether a git option before the subcommand points git at another directory than the one it runs in:
// --git-dir and --work-tree (with "=" or with the value in the next word), and a -c or --config-env that
// sets core.worktree.
function redirectsGit(option, value) {
  if (/^--(git-dir|work-tree)(=|$)/.test(option)) return true
  if (option === '-c' || option === '--config-env') return /^core\.worktree(=|$)/i.test(value ?? '')
  return /^--config-env=core\.worktree(=|$)/i.test(option)
}

// A git command's -C directories, its subcommand and the words after it, or null when the words are not git.
// redirected tells that an option before the subcommand points git at another directory (redirectsGit).
function gitCall(words) {
  if (words[0] !== 'git') return null
  const dirs = []
  let redirected = false
  let i = 1
  while (i < words.length && words[i].startsWith('-')) {
    if (words[i] === '-C') dirs.push(words[i + 1] ?? '')
    if (redirectsGit(words[i], words[i + 1])) redirected = true
    i += GIT_VALUED.includes(words[i]) ? 2 : 1
  }
  return { dirs, sub: words[i], args: words.slice(i + 1), redirected }
}

const MAIN_BRANCHES = new Set(['main', 'master'])
// The options of git checkout and git switch that create a branch and make it current, with its name after them.
const NEW_BRANCH = ['-b', '-B', '-c', '-C']
// The merge options that do not merge: they abort, continue or quit a merge in progress.
const MERGE_CONTROL = ['--abort', '--continue', '--quit']

// The branch that a git checkout or switch leaves current: its name; null when it is not known (detached, "-",
// or a commit that is no branch, or a directory that cannot be read); or undefined when it leaves the branch as
// it is (a path checkout).
function switchedTo(args, dir) {
  const created = args.findIndex((a) => NEW_BRANCH.includes(a))
  if (created !== -1) return args[created + 1] ?? null
  if (args.some((a) => a === '--detach' || a === '-d')) return null
  const target = args.find((a) => !a.startsWith('-'))
  if (target === undefined) return undefined
  if (MAIN_BRANCHES.has(target)) return target
  if (target === '-' || dir === null) return null
  const { git } = require('./git.js')
  if (git(['show-ref', '--verify', '--quiet', `refs/heads/${target}`], dir, { allowFail: true }).status === 0) return target
  if (git(['rev-parse', '--verify', '--quiet', `${target}^{commit}`], dir, { allowFail: true }).status === 0) return null
  return undefined
}

// Moves the sequence past one segment: cd changes the directory of the rest of the line, and git checkout or
// git switch changes the branch of the directory it runs in. Any other segment leaves the sequence as it is.
function followSegment(words, sequence) {
  if (words[0] === 'cd') {
    sequence.here = words.length > 1 ? resolveDir(sequence.here, words[1], sequence.home) : null
    return
  }
  const git = gitCall(words)
  if (git === null || (git.sub !== 'checkout' && git.sub !== 'switch')) return
  const dir = gitDirOf(sequence, git.dirs)
  let branch
  try {
    branch = switchedTo(git.args, dir)
  } catch {
    branch = null
  }
  if (branch !== undefined) sequence.branches.set(dir, branch)
}

// Whether a git merge lands on main or master: the branch of its directory, after the switches before it in the
// line. A merge that aborts, continues or quits is not one.
function landsOnMain(git, sequence) {
  if (git.sub !== 'merge' || git.args.some((a) => MERGE_CONTROL.includes(a))) return false
  return MAIN_BRANCHES.has(branchOf(sequence, gitDirOf(sequence, git.dirs)))
}

// Whether dir is a linked copy of Aether: under <repo>/.aether/worktrees/<runId>/<unit>, or a Claude Code agent
// worktree under <repo>/.claude/worktrees/agent-<hex>, where the unit folder holds a .git file (git writes one for
// a linked worktree, a checkout holds a .git folder). A path with "$" is not read, so it is not one, and the
// directory is read where it really is: a symlink under .aether/worktrees/ or .claude/worktrees/ that points at
// another worktree is not a copy of Aether (spec 054 R5). A repository whose .aether or .claude folder is itself a
// symlink has no .aether or .claude part in its real path, so it reads as no copy: the safe side, delete. A file
// of a copy is no directory to run in (a cd to it fails, and the line goes on where it was), so it is not one either.
function isAetherWorktreeDir(dir) {
  if (typeof dir !== 'string' || dir.includes('$')) return false
  let real
  try {
    real = fs.realpathSync(dir)
    if (!fs.statSync(real).isDirectory()) return false
  } catch {
    return false
  }
  const parts = real.split(path.sep)
  for (let i = 0; i + 2 < parts.length; i++) {
    let unit = null
    if (parts[i] === '.aether' && parts[i + 1] === 'worktrees' && i + 3 < parts.length) {
      unit = parts.slice(0, i + 4).join(path.sep)
    } else if (parts[i] === '.claude' && parts[i + 1] === 'worktrees' && /^agent-[0-9a-f]+$/i.test(parts[i + 2])) {
      unit = parts.slice(0, i + 3).join(path.sep)
    }
    if (!unit) continue
    try {
      if (fs.lstatSync(path.join(unit, '.git')).isFile()) return true
    } catch { /* no .git here: not this copy */ }
  }
  return false
}

// Whether a git reset --hard or a git merge --ff-only runs in a linked copy of Aether, where it only cleans the
// copy up: such a command is neither delete nor merge-main (spec 054 R5). It is not read as a cleanup when git
// is pointed elsewhere, by an option (--git-dir, --work-tree, -c core.worktree) or by the line (unsettlesDir):
// then the directory is not known to be the copy, and the class stays. A copy that has main or master checked
// out is not exempt either, because a merge or reset there moves main or master.
function isAetherCleanup(git, sequence) {
  const reset = git.sub === 'reset' && git.args.includes('--hard')
  const merge = git.sub === 'merge' && git.args.includes('--ff-only')
  if (!(reset || merge) || git.redirected || sequence.dirUnknown) return false
  const dir = gitDirOf(sequence, git.dirs)
  if (!isAetherWorktreeDir(dir)) return false
  return !MAIN_BRANCHES.has(branchOf(sequence, dir))
}

// Whether a wrapper in front of a command runs it in another directory: env -C or --chdir, sudo -D or --chdir,
// with the directory attached or in the next word. prefix is the words that dropWrappers took off; a word that
// is no wrapper name (an assignment, or the value of an option such as sudo -u root) leaves the wrapper as it is.
const DIR_WRAPPERS = new Set(['sudo', 'env', 'timeout', 'nice', 'exec', 'nohup', 'time', 'command'])
function wrapperMovesDir(prefix) {
  let wrapper = null
  for (const word of prefix) {
    if (!word.startsWith('-')) wrapper = DIR_WRAPPERS.has(nameOf(word)) ? nameOf(word) : wrapper
    else if (word.startsWith('--chdir') && (wrapper === 'env' || wrapper === 'sudo')) return true
    else if (wrapper === 'env' && /^-[^-]*C/.test(word)) return true
    else if (wrapper === 'sudo' && /^-[^-]*D/.test(word)) return true
  }
  return false
}

// Whether a command line runs some of its commands in a shell of their own, where a cd does not reach the rest of
// the line: a subshell, a substitution or a backquote ("(", ")", "`"), a pipe ("|" or "|&", not "||"), or a job in
// the background (an "&" that is not part of "&&", ">&", "<&" or "&>"). Quotes are not read: a line read as one
// that does only keeps a class.
function runsInOtherShells(command) {
  return /[()`]/.test(command) || /(^|[^|])\|(?!\|)/.test(command) || /(^|[^&<>])&(?![&>])/.test(command)
}

// Whether a segment's cd surely moves the shell that runs the rest of the line: it is the first command of a plain
// line of the top-level shell (opensLine, from collectCommand), so it runs, and runs in that shell; and it is the
// shell's own cd, written cd, builtin cd or command cd. A cd after another command can be skipped (false && cd X;
// or true || cd X &&), one in a condition, a function, a nested shell or a substitution may run elsewhere or never,
// a wrapper (env cd, /usr/bin/cd) runs a cd program of its own, and an assignment (CDPATH=…) can send it elsewhere.
function isShellCd(words, opensLine) {
  if (!opensLine) return false
  return words[0] === 'cd' || ((words[0] === 'builtin' || words[0] === 'command') && words[1] === 'cd')
}

// The commands that move the directory of the shell in a way that is not followed: pushd and popd, and source or
// "." with a script that is not read.
const UNFOLLOWED_MOVES = new Set(['pushd', 'popd', 'source', '.'])

// Whether a segment leaves the directory, or where git acts, not known for the rest of the line: it sets any GIT_
// variable (GIT_DIR, GIT_WORK_TREE, or core.worktree through GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n,
// GIT_CONFIG_VALUE_n or GIT_CONFIG_PARAMETERS; as an assignment, after env, or after export), a wrapper runs it in
// another directory (wrapperMovesDir), it is a command of UNFOLLOWED_MOVES, or it is a cd that is not surely the
// shell's (isShellCd). named is the segment's words as followSegment reads them. Reading too many as unsettled
// only keeps a class.
function unsettlesDir(words, named, prefix, opensLine) {
  return words.some((word) => /^GIT_[A-Za-z0-9_]*=/.test(word)) || wrapperMovesDir(prefix) ||
    UNFOLLOWED_MOVES.has(named[0]) || (named[0] === 'cd' && !isShellCd(words, opensLine))
}

// The matches of one command's words, appended to out: at most one per class, in reading order. A
// shell or eval is matched by the script it runs, one level deeper, and a shell that takes its
// script from a heredoc is matched the same way by each heredoc body it started. A heredoc to any
// other command stays text. When wanted is given, only that class is appended. opensLine tells that the segment
// is the first command of a plain line of the top-level shell (collectCommand).
function collectWords(words, depth, wanted, sequence, out, env = process.env, writes = false, opensLine = false) {
  const unwrapped = dropWrappers(words)
  // A command run by its path, such as /usr/bin/git, is matched by its name.
  const named = unwrapped.length > 0 ? [nameOf(unwrapped[0]), ...unwrapped.slice(1)] : unwrapped
  // builtin cd, builtin pushd and builtin popd move the directory as cd, pushd and popd do.
  const moving = named[0] === 'builtin' ? named.slice(1) : named
  followSegment(moving, sequence)
  if (unsettlesDir(words, moving, words.slice(0, words.length - unwrapped.length), opensLine)) sequence.dirUnknown = true
  const started = Array.isArray(words.heredocs) ? words.heredocs : []
  if (started.length > 0 && SHELLS.has(named[0]) && shellReadsStdin(named.slice(1)) && depth < MAX_NESTING) {
    for (const body of started) collectCommand(body.text, depth + 1, wanted, sequence, out, env)
  }
  const command = dropGitOptions(named)
  const script = scriptOf(command)
  if (script !== null) {
    if (depth < MAX_NESTING) collectCommand(script, depth + 1, wanted, sequence, out, env)
    return
  }
  const git = gitCall(named)
  const mergesToMain = git !== null && landsOnMain(git, sequence)
  const cleanup = git !== null && isAetherCleanup(git, sequence)
  const found = cleanup ? null : mergesToMain ? { cls: 'merge-main', head: ['git', 'merge'] } : subcommandOf(command)
  const install = isSkillInstallSegment(words, named, sequence.here, env, writes) ? { cls: 'skill-install', head: named.slice(0, 2) } : null
  // The tidy targets of this segment, read in the directory it runs in (spec 030 R38). Its first one makes the delete class.
  const tidy = tidyTargetsOf(command, git !== null ? gitDirOf(sequence, git.dirs) : sequence.here, sequence.home)
  sequence.targets.push(...tidy)
  const removal = tidy.length > 0 ? { cls: 'delete', head: command.slice(0, command[0] === 'git' ? 2 : 1) } : null
  // A segment can be two classes at once, such as a push that names the personal skills folder: each is kept once.
  for (const match of [found, install, removal]) {
    if (match !== null && (wanted === null || match.cls === wanted) && !out.some((f) => f.cls === match.cls)) out.push(match)
  }
}

// The matches among a command's segments, appended to out in reading order. Whether the line writes anywhere
// (segmentsWrite) is read once per command, so a read-only segment that names the personal skill folder stays
// read-only only when nothing else in the line writes; a nested script reads its own line when it is collected.
// Only the first segment of a top-level line with no command in a shell of its own (runsInOtherShells) opens a
// plain line: a cd there is the one a cleanup of a copy of Aether trusts (isShellCd).
function collectCommand(command, depth, wanted, sequence, out, env = process.env) {
  if (typeof command !== 'string') return
  const segments = segmentsOf(command)
  const writes = segmentsWrite(segments)
  const plain = depth === 0 && !runsInOtherShells(command)
  segments.forEach((words, index) => collectWords(words, depth, wanted, sequence, out, env, writes, plain && index === 0))
}

// The first match among a command's segments, or the first of class wanted when it is given.
function matchCommand(command, depth, wanted = null, sequence = sequenceOf(), env = process.env) {
  const out = []
  collectCommand(command, depth, wanted, sequence, out, env)
  return out.length === 0 ? null : out[0]
}

// The distinct irreversible classes of a Bash command, in order of appearance: 'merge-main', 'push',
// 'publish', 'deploy', 'delete', 'credentials', and 'skill-install' (spec 030 R25 R30; the guard does
// not detect paid calls). The delete class also comes from the removals and renames that aether:tidy
// orders (spec 030 R38, tidyTargetsOf), at the place of the segment that names the first one. Every
// segment counts, including sequences, pipes, subshells, substitutions and nested scripts, in the order
// they run. A git merge needs cwd, the directory the command runs in, to know its branch: without it,
// only a checkout or switch to main earlier in the line makes it merge-main.
function irreversibleClasses(command, cwd, env = process.env) {
  const out = []
  collectCommand(command, 0, null, sequenceOf(cwd, (env && env.HOME) || os.homedir()), out, env)
  return out.map((found) => found.cls)
}

// The irreversible class of a Bash command, or null. The first class of the line decides.
function irreversibleClass(command, cwd, env = process.env) {
  return irreversibleClasses(command, cwd, env)[0] ?? null
}

// The secret values that the owner's list must not keep: a NAME=value word whose name holds one of these,
// a value after a secret flag (as "--flag value" or "--flag=value"), and the user-info of a URL.
const SECRET_NAME = /TOKEN|KEY|SECRET|PASS|AUTH/i
const SECRET_ASSIGNMENT = /(^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|()]*)/g
const SECRET_FLAG = /(^|\s)(--(?:token|password|passwd|secret|otp|api-key|auth|body))(=|\s+)("[^"]*"|'[^']*'|[^\s;&|()]*)/g
const URL_USER_INFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g

// The command with its secret values replaced, and the rest of it spelled as it was.
function redactValues(command) {
  return command
    .replace(SECRET_ASSIGNMENT, (match, lead, name) => (SECRET_NAME.test(name) ? `${lead}${name}=[redacted]` : match))
    .replace(SECRET_FLAG, (match, lead, flag, sep) => `${lead}${flag}${sep}[redacted]`)
    .replace(URL_USER_INFO, '$1[redacted]@')
}

// The command as the owner's list keeps it. A command with a credentials segment keeps only that segment's
// subcommand, whatever the command's class, since the arguments of a credentials command are the secret.
// Any other command keeps its spelling, with its secret values redacted.
function redactCommand(command, cls) {
  if (typeof command !== 'string') return ''
  const credentials = matchCommand(command, 0, 'credentials')
  if (credentials !== null) return [...credentials.head, '[arguments redacted]'].join(' ')
  return cls === 'credentials' ? '[redacted]' : redactValues(command)
}

// These checks are a tripwire, not a shell interpreter. They cannot see names built at runtime,
// relative names after cd, names assembled across commands, unlisted programs deleting directories,
// whole-tree commands without operands, or functions and aliases retained by a shell.
const READ_COMMANDS = new Set('echo printf cat more head tail cut grep egrep fgrep ls stat wc diff cmp jq test ['.split(' '))
const WRITE_COMMANDS = new Set('rm rmdir unlink mv cp rsync install ln chmod chown chgrp truncate shred dd tar unzip patch'.split(' '))
// The read-only extras of READ_COMMANDS, the git subcommands that only read, and the words of a node -e program that write.
const READ_ONLY_EXTRA = new Set(['sort'])
const GIT_READS = new Set('status log show diff grep rev-parse ls-files ls-tree cat-file blame describe shortlog rev-list'.split(' '))
const GH_READS = new Set(['view', 'list', 'status', 'diff', 'checks'])
// Whole names only, with an optional Sync: a bare `rm` inside a path (`/home/germ/`) is not a call.
const NODE_WRITE_APIS = /\b(?:writeFile|appendFile|writeSync|open|rm|rmdir|unlink|rename|copyFile|cp|truncate|ftruncate|symlink|chmod|chown|createWriteStream|mkdir|child_process|spawn|exec|execFile|fork)(?:Sync)?\b/
// The words that open a command in a shell loop or a condition: the command after them is the one that runs.
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '(', '!'])
// The wrappers that run the command after them, and the options of the wrappers and of rm-like commands that take a value.
const COMMAND_WRAPPERS = new Set(['env', 'sudo', 'nice', 'timeout', 'nohup', 'exec', 'command', 'time', 'builtin'])
const VALUED_OPTIONS = new Set(['-C', '-u', '-S', '-n', '-s', '-P', '-I', '-d', '-t', '-o', '-g', '-D'])
// The protected names of the autonomy registry and run states (grants.json, run.json and awake.json, the sleep gaps of a run;
// trusted.json is checked by trustedWrite).
const PROTECTED_NAME = /(^|[^A-Za-z0-9_.-])(grants\.json|run\.json|awake\.json)(?![A-Za-z0-9_.-])/

function lineShape(command) {
  let plain = true
  let quote = null
  let word = ''
  let active = false
  let words = []
  const commands = []
  const endWord = () => { if (active) words.push(word); word = ''; active = false }
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = [] }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i], next = command[i + 1]
    if (ch === '\\' && quote !== "'") { active = true; if (next !== undefined) word += command[++i]; continue }
    if (quote) {
      if (ch === quote) { quote = null; continue }
      // A `>` inside quotes is text, not a redirection (issue 180): it keeps a read plain.
      // Every other shell character there still ends it, as does a quote left unbalanced.
      if (';&<'.includes(ch) || (quote !== "'" && (ch === '`' || (ch === '$' && next === '(')))) plain = false
      word += ch; active = true; continue
    }
    if (ch === "'" || ch === '"') { quote = ch; active = true; continue }
    // A redirection (`>`, `>&`, `&>`) is read by redirectTargets, not here; a plain `&` (a background job or `&&`) is not
    // plain, and neither is a process substitution (`<(`, `>(`), which runs a command of its own.
    // A read-write redirection (`<>`, `n<>`) opens its file for writing too, and redirectTargets does not name it.
    if (ch === '`' || (ch === '$' && next === '(') || ch === ';' || (ch === '&' && command[i - 1] !== '>' && next !== '>') || ((ch === '<' || ch === '>') && next === '(') || (ch === '<' && next === '>')) plain = false
    if (ch === '\n') { if (command.slice(i + 1).trim()) plain = false; endCommand(); continue }
    if (ch === '|' && next === '|') { plain = false; endCommand(); i++; continue }
    if (ch === '|') { endCommand(); if (next === '&') i++; continue }
    if (/\s/.test(ch)) { endWord(); continue }
    word += ch; active = true
  }
  if (quote) plain = false
  endCommand()
  return { plain, commands }
}

function normalizeMention(word) {
  return word.replace(/\/+/g, '/').replace(/(^|\/)\.\//g, '$1').replace(/(?:\/\.?|\/\*)+$/, '')
}

function directoryMention(word, agentType) {
  const w = normalizeMention(word)
  // A run's diary.md and brief.md are writable through Bash exactly as Write allows them: never for the Examiner,
  // which Write confines to .aether/exam/ (issue 239).
  if (AUTONOMY_DOC.test(w)) return agentType === EXAMINER
  return /(?:^|\/)\.aether(?:\/autonomy)?$/.test(w) || w === 'autonomy' || w.includes('.aether/autonomy/') || /^auto-\d{8}-\d{6}-[a-z0-9]{4}$/.test(w) || /(?:=|-[^-]*t)\.aether\/autonomy$/.test(w)
}

// The paths a wildcard word must not reach: the directory, the registry and a run state.
const PATTERN_TARGETS = ['.aether/autonomy', '.aether/autonomy/grants.json', '.aether/autonomy/auto-20261009-200000-ab12/run.json']

// A glob component as a regular expression: * and ** (any run), ? (one character), [...] with ranges and ! or ^
// negation, everything else literal. It does not expand classes, so its cost does not grow with their number.
function globPart(part) {
  let re = ''
  for (let i = 0; i < part.length; i++) {
    const c = part[i]
    if (c === '*') {
      if (part[i + 1] === '*') {
        while (part[i + 1] === '*') i++
        re += '.*'
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if (c === '[') {
      const close = part.indexOf(']', i + 2)
      if (close < 0) {
        re += '\\['
      } else {
        let cls = part.slice(i + 1, close).replace(/\\/g, '\\\\')
        if (cls[0] === '!') cls = '^' + cls.slice(1)
        re += '[' + cls + ']'
        i = close
      }
    } else {
      re += c.replace(/[.+^${}()|\\\]]/g, '\\$&')
    }
  }
  return re
}

// The word with its first {a,b} group replaced by each alternative, until none is left (at most 64 words).
function braceAlternatives(word) {
  const found = word.match(/\{([^{}]*,[^{}]*)\}/)
  if (!found) return [word]
  const out = []
  for (const alternative of found[1].split(',')) {
    for (const expanded of braceAlternatives(word.replace(found[0], alternative))) {
      if (out.length < 64) out.push(expanded)
    }
  }
  return out
}

// A word with a wildcard that can reach a protected path. A pattern carries its own prefix (an absolute path, ../,
// $PWD/), so every suffix of the pattern, from each /, is tested against the paths: the end is anchored and any
// prefix is allowed.
function patternMention(word) {
  const w = word.replace(/\/+/g, '/').replace(/(^|\/)\.\//g, '$1')
  if (!/[*?[{]/.test(w) || !/(?:\.aether|autonomy)/.test(w)) return false
  return braceAlternatives(w).some((alternative) => {
    const parts = alternative.split('/')
    for (let k = 0; k < parts.length; k++) {
      const re = new RegExp('^' + parts.slice(k).map(globPart).join('/') + '$')
      if (PATTERN_TARGETS.some((target) => re.test(target))) return true
    }
    return false
  })
}

function protectedMention(command, cwd = process.cwd(), agentType) {
  const exempt = lineOnlyReads(command) || (authorizedCall(command, cwd) && !command.includes('<<'))
  const segments = commandSegments(command)
  // Output redirections also protect other files and directories beneath autonomy. A `>` inside
  // quotes is text, not a redirection (issue 180): only an unquoted one counts. The text after a
  // `>` read inside an unterminated quote starts with its space, which the matchers must not see.
  // A target that names a variable is read with the assignments before it (spec 054 R4). The destination of a wrapper
  // option (time -o FILE) is a redirection too, with the same rules (#355, R5, review 3 finding 19).
  for (const targets of resolvedRedirects(segments, writeRedirects)) {
    for (const target of targets) {
      if (PROTECTED_NAME.test(target) || patternMention(target) || directoryMention(target, agentType)) return target
    }
  }
  if (exempt) return null
  // The words that name a protected path, except the text of a message flag: a commit message or a verdict may name it.
  const words = segments.flatMap(messageTextless)
  const direct = words.find((w) => PROTECTED_NAME.test(w) || patternMention(w))
  if (direct) return direct
  const writer = segments.some(runsWriteCommand) || (words.some((w) => nameOf(w) === 'find') && words.some((w) => ['-delete', '-exec', '-execdir'].includes(w)))
  return writer ? words.find((w) => directoryMention(w, agentType)) || null : null
}

// Whether a command line only reads (spec 054 R1): no chaining, substitution or unquoted background, and every
// segment is a read (lineOnlyReads is the test of the segments below). A redirection to a file other than
// /dev/null or a descriptor is a write when the line names a protected path, so a copy of the registry stays refused.
function lineOnlyReads(command) {
  if (!lineShape(command).plain) {
    // An inventory can contain several independent pipelines (#369). Check each physical line
    // and the whole set below. A redirect on any line still counts against all protected paths.
    const lines = command.split('\n').filter(line => line.trim())
    if (lines.length < 2 || lines.some(line => !lineShape(line).plain || /[\\|]\s*$|^\s*\||<</.test(line))) return false
    if (!commandSegments(command).every(segment => ['ls', 'cat', 'head', 'tail', 'cut', 'echo', 'grep', 'git'].includes(segment[0]))) return false
  }
  const segments = commandSegments(command)
  if (segments.length === 0 || !segments.every(isReadSegment)) return false
  const copies = segments.some((segment) => redirectTargets(segment).some((target) => target !== '/dev/null'))
  return !(copies && segments.flat().some((w) => PROTECTED_NAME.test(w) || patternMention(w) || directoryMention(w)))
}

// Whether a segment only reads: a read command, a sed whose options only read and whose script does not write, a
// node -e whose program has no write API, a git subcommand that only reads, or a find or gh read (isReadOnlySegment).
// The words in front of the command, which dropWrappers takes off, hold no option and no assignment: a wrapper option
// can write or run a command (`time --output=FILE`, `env -S'sh -c …'`), and so can an assignment that the program
// runs (`GH_BROWSER=…`, `GIT_PAGER=…`). A bare wrapper, as in `sudo cat x` or `timeout 5 cat x`, still reads.
function isReadSegment(segment) {
  const named = namedOf(segment)
  if (named.length === 0) return false
  const prefix = segment.slice(0, segment.length - named.length)
  if (prefix.some((word) => word.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) return false
  const [cmd] = named
  if (READ_COMMANDS.has(cmd)) return true
  if (READ_ONLY_EXTRA.has(cmd)) return !named.slice(1).some(namesOutputFile)
  if (cmd === 'sed') return sedReads(named.slice(1))
  if (cmd === 'node') return named[1] === '-e' && named.length === 3 && !NODE_WRITE_APIS.test(named[2])
  if (cmd === 'git') {
    const git = gitCall(named)
    return git !== null && GIT_READS.has(git.sub) && !gitRuns(named, git)
  }
  if (cmd === 'gh') return ['issue', 'pr'].includes(named[1]) && GH_READS.has(named[2])
  return cmd === 'find' && isReadOnlySegment(named)
}

// Whether an option of sort writes a file: `-o`, alone or inside a cluster (`-ro`), or `--output` with its value joined
// or apart, and every shortened spelling of the long option that sort accepts (`--o`, `--out`): `--output` is sort's
// only long option that starts with `o`. The file is named by the option, not by a redirection, so the segment is a write.
function namesOutputFile(arg) {
  return /^--o/.test(arg) || (/^-[^-]/.test(arg) && arg.includes('o'))
}

// Whether a git call writes a file or runs a command through its options, so that it is not a read: a config set
// before the subcommand (`-c diff.external=…`, `--config-env`), an output file (`--output`, and its spellings from
// `--ou`; a git `-o` is no output file, as in `git grep -o`), or a pager command (`-O`, alone or in a cluster, and
// `--open-files-in-pager`, from `--op`). An assignment before git (`GIT_EXTERNAL_DIFF=…`) is read by isReadSegment.
function gitRuns(named, git) {
  const before = named.slice(1, named.length - git.args.length - 1)
  if (before.some((word) => word.startsWith('-c') || word.startsWith('--config-env'))) return true
  return git.args.some((arg) => /^--(ou|op)/.test(arg) || /^-[^-]*O/.test(arg))
}

// The long options of sed that only read. With the short ones of SED_READ_CLUSTER, -e, --expression and -l, they are
// the only options a sed that reads may have.
const SED_READ_LONG = new Set(['--quiet', '--silent', '--regexp-extended', '--separate', '--unbuffered', '--null-data', '--zero-terminated', '--posix', '--debug', '--sandbox'])
// -n, -E, -r, -s, -u and -z, alone or in a cluster.
const SED_READ_CLUSTER = /^-[nErsuz]+$/
// -e, or a cluster of the read letters that ends in e: the rest of the word is the script, or the next word when none.
const SED_ATTACHED_SCRIPT = /^-[nErsuz]*e(.*)$/s

// Whether a sed reads: every option is a read option (sedScripts), and no script writes (sedScriptWrites).
function sedReads(args) {
  const scripts = sedScripts(args)
  return scripts !== null && !scripts.some(sedScriptWrites)
}

// The scripts of a sed command, or null when one of its words is an option that is not a read option. The read options
// are an allowlist: -n, -E, -r, -s, -u, -z, alone or in a cluster, and their long names (SED_READ_LONG); -e or
// --expression with the script as the next word, --expression=SCRIPT, and a script attached to -e or to a cluster
// that ends in e (`-e'w x'`, `-ne1p`); -l N and --line-length=N. Any other option is not a read: -i and every
// shortened spelling of --in-place (`--in`, `--i`), -f and its script file, a shortened --expression (`--exp=`)
// and every option sed may add. Without -e or --expression the first operand is the script.
function sedScripts(args) {
  const scripts = []
  let haveScript = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('-')) {
      if (!haveScript) { scripts.push(a); haveScript = true }
      continue
    }
    if (SED_READ_CLUSTER.test(a) || SED_READ_LONG.has(a) || a.startsWith('--line-length=')) continue
    if (a === '-l') { i++; continue }
    if (a === '--expression') { scripts.push(args[++i] ?? ''); haveScript = true; continue }
    if (a.startsWith('--expression=')) { scripts.push(a.slice('--expression='.length)); haveScript = true; continue }
    const attached = a.match(SED_ATTACHED_SCRIPT)
    if (!attached) return null
    scripts.push(attached[1] !== '' ? attached[1] : (args[++i] ?? ''))
    haveScript = true
  }
  return scripts
}

// Whether a sed script holds a command that writes: w, W or e, or an s command with a w or e flag. Regex addresses
// and s commands are read first, so their letters are not taken for commands; any other w, W or e counts.
function sedScriptWrites(script) {
  let i = 0
  while (i < script.length) {
    const c = script[i]
    if (c === '\\') { i += 2; continue }
    if (c === '/') { i = skipDelimited(script, i + 1, '/'); continue }
    const delim = script[i + 1]
    // A y command is two delimited parts, as an s command is: the text after them is read for commands again.
    if (c === 'y' && delim !== undefined && !/[A-Za-z0-9\s\\]/.test(delim)) {
      i = skipDelimited(script, skipDelimited(script, i + 2, delim), delim)
      continue
    }
    if (c === 's' && delim !== undefined && !/[A-Za-z0-9\s\\]/.test(delim)) {
      let j = skipDelimited(script, i + 2, delim)
      j = skipDelimited(script, j, delim)
      let flags = ''
      while (j < script.length && !';\n}'.includes(script[j])) flags += script[j++]
      if (/[we]/.test(flags)) return true
      i = j
      continue
    }
    if ('wWe'.includes(c)) return true
    i++
  }
  return false
}

// The index just past the next unescaped delim in text from start, or the end of the text.
function skipDelimited(text, start, delim) {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === delim) return i + 1
  }
  return text.length
}

// Whether the command of a line is a read-only command that the line names with an exemption: the authorized
// aether-autonomy call (its bare name, or node on the plugin's bin), which names the folders its grants allow.
function authorizedCall(command, cwd) {
  const shape = lineShape(command)
  const single = shape.commands.length === 1 ? shape.commands[0] : []
  const call = single[0] === 'aether-autonomy' || (single[0] === 'node' && Boolean(single[1]) && path.resolve(cwd, single[1]) === path.resolve(__dirname, '../bin/aether-autonomy'))
  return shape.plain && call
}

// The words of a segment without the text of its message flags: the value of -m or --message of git commit, of
// --body, -b or --title of gh issue or gh pr create, comment and edit, of --reason and --finding of aether-delegate
// verdict, and of --text of aether-delegate answer. Nothing else is exempt: a word that names a protected path elsewhere in a command still counts.
function messageTextless(segment) {
  const flags = messageFlagsOf(segment)
  if (flags.length === 0) return segment
  const out = []
  for (let i = 0; i < segment.length; i++) {
    const word = segment[i]
    if (flags.includes(word)) { i++; continue }
    if (flags.some((flag) => word.startsWith(`${flag}=`))) continue
    out.push(word)
  }
  return out
}

// The message flags of a segment's command (see messageTextless), or none.
function messageFlagsOf(segment) {
  const unwrapped = dropWrappers(segment)
  if (unwrapped.length === 0) return []
  const named = [nameOf(unwrapped[0]), ...unwrapped.slice(1)]
  const git = gitCall(named)
  if (git !== null && git.sub === 'commit') return ['-m', '--message']
  if (named[0] === 'gh' && ['issue', 'pr'].includes(named[1]) && ['create', 'comment', 'edit'].includes(named[2])) return ['--body', '-b', '--title']
  if (named[0] === 'aether-delegate' && named[1] === 'verdict') return ['--reason', '--finding']
  if (named[0] === 'aether-delegate' && named[1] === 'answer') return ['--text']
  return []
}

// Whether a segment runs a write command in its command position: its own name is a WRITE_COMMANDS word, or the
// command that xargs runs is one. A label that is a write command's name, as in `git commit -m rm`, is not.
function runsWriteCommand(segment) {
  const named = namedOf(segment)
  let first = named
  while (first.length > 0 && SHELL_KEYWORDS.has(first[0])) first = first.slice(1)
  if (first.length === 0) return false
  if (first[0] === 'xargs') {
    const at = xargsRunsAt(first)
    return at < first.length && WRITE_COMMANDS.has(nameOf(first[at]))
  }
  // git rm and git mv are the git forms of the removal and the move.
  if (first[0] === 'git') {
    const git = gitCall(first)
    if (git !== null && ['rm', 'mv'].includes(git.sub)) return true
  }
  return WRITE_COMMANDS.has(first[0]) || WRITE_COMMANDS.has(nameOf(commandPosition(segment)))
}

// The first word of a segment that runs a command, past its wrappers, assignments, options and the values of the
// options that take one (as env -C dir mv does, which dropWrappers does not read); '' when there is none.
function commandPosition(segment) {
  for (let i = 0; i < segment.length; i++) {
    const word = segment[i]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || COMMAND_WRAPPERS.has(nameOf(word))) continue
    if (word.startsWith('-')) {
      if (VALUED_OPTIONS.has(word)) i++
      continue
    }
    return word
  }
  return ''
}

function writeRedirects(segment) {
  return [...redirectTargets(segment), ...wrapperWrites(segment)]
}

// The redirection targets of each segment, in order, with the VAR=value assignments that come before them in the
// line substituted for $VAR and ${VAR} (spec 054 R4). A name without a value before it stays as it is.
function resolvedRedirects(segments, targetsOf = redirectTargets) {
  const values = new Map()
  return segments.map((segment) => {
    for (const [name, value] of leadingAssignments(segment)) values.set(name, value)
    return targetsOf(segment).map((target) => target.replace(/\$\{(\w+)\}|\$(\w+)/g, (match, braced, bare) => {
      const key = braced ?? bare
      return values.has(key) ? values.get(key) : match
    }))
  })
}

// The NAME=value words at the start of a segment, in order (no command expansion).
function leadingAssignments(segment) {
  const out = []
  for (const word of segment) {
    const found = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s)
    if (!found) break
    out.push([found[1], found[2]])
  }
  return out
}

const CLAUDE_CONFIG = /(?:^|[\s'"`;|&()=,<>])((?:[^\s'"`;|&()=,<>]+\/)?\.claude\/(?:settings\.json|settings\.local\.json|hooks(?:\/[^\s'"`;|&()<>]*)?))(?=$|[\s'"`;|&()=,<>])/

function claudeConfigPath(str) {
  const m = typeof str === 'string' && str.match(CLAUDE_CONFIG)
  return m ? m[1] : null
}

// The words of a segment that a write can name: its redirection targets, then, unless the command is read-only
// (READ_COMMANDS, by its name after the wrappers), every word of the segment. The file that an option of a wrapper
// writes (time -o FILE) is a target too, as a redirection is, also when the command reads.
function writeTargets(segment, redirects = redirectTargets(segment)) {
  const unwrapped = dropWrappers(segment)
  const cmd = unwrapped.length ? nameOf(unwrapped[0]) : ''
  // The destinations of the wrapper options count for every command (#355, review 2): a raw word such as -o~/x is not a path.
  if (READ_COMMANDS.has(cmd)) return [...redirects, ...wrapperWrites(segment)]
  return [...redirects, ...wrapperWrites(segment), ...messageTextless(segment)]
}

// Limit A14 (spec 030): commands that assemble the path at runtime (e.g. a script building .claude/ dynamically) cannot be detected.
function claudeConfigWrite(command) {
  if (typeof command !== 'string') return null
  const segments = commandSegments(command)
  const writes = segmentsWrite(segments)
  const reads = lineOnlyReads(command)
  const redirects = resolvedRedirects(segments, writeRedirects)
  for (let k = 0; k < segments.length; k++) {
    for (const target of segmentTargets(segments[k], writes, segments, redirects[k], reads)) {
      const configTarget = claudeConfigPath(target)
      if (configTarget) return configTarget
    }
  }
  return null
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isPersonalSkillPath(str, home) {
  if (typeof str !== 'string' || !str) return false
  const homes = new Set()
  if (home) {
    homes.add(home.replace(/\/+$/, ''))
    try {
      const real = fs.realpathSync(home)
      if (real) homes.add(real.replace(/\/+$/, ''))
    } catch { /* ignore */ }
  }
  const alts = ['~', '\\$HOME', '\\$\\{HOME\\}']
  for (const h of homes) {
    alts.push(escapeRegex(h))
  }
  const re = new RegExp(`(^|[\\s'"=])(?:${alts.join('|')})/\\.(?:agents|claude)/skills(?:/|$|[\\s'"\`;|&()])`)
  return re.test(str)
}

// The path of this plugin's aether-autonomy bin. A call to it names the folders its grants allow without writing there.
const AUTONOMY_BIN = path.resolve(__dirname, '../bin/aether-autonomy')

// Whether a segment calls aether-autonomy: by its bare name, or as node runs that file from the working folder here.
function isAutonomyCall(words, here) {
  if (words[0] === 'aether-autonomy') return true
  return words[0] === 'node' && typeof words[1] === 'string' && here !== null && path.resolve(here, words[1]) === AUTONOMY_BIN
}

// A word spelled so that installClass reads it back as one word. An empty word has no spelling the parser keeps, so it
// becomes a dot: a source that names no author, which holds the install instead of shifting the words after it.
function spelledWord(word) {
  if (word === '') return '.'
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `"${word.replace(/["\\]/g, '\\$&')}"`
}

// The find actions that write: a find without any of them only reads. gh issue and gh pr only read too.
const FIND_WRITE_ACTIONS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'])

// The commands that only read their input, so a find or gh read piped through them stays a read. Anything
// else — xargs, tee, perl, sed, while, echo — may carry a found path to a write, so when in doubt the guard
// refuses: a find or gh segment that shares its line with one of those is read in full.
const KNOWN_READERS = new Set(['grep', 'egrep', 'fgrep', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'cat', 'jq', 'less', 'more'])

// The index of the command xargs runs, past its options: an option value or an echo argument
// named rm is not the verb (as tidyTargetsOf reads them).
function xargsRunsAt(command) {
  let index = 1
  while (index < command.length && command[index].startsWith('-')) {
    const option = command[index++]
    if (option === '--') break
    if (XARGS_VALUED.includes(option)) index++
  }
  return index
}

// Whether a sed flag edits in place: with one of them sed writes, without them sed only reads.
function isSedInPlace(word) {
  return word.startsWith('-i') || word === '--in-place' || word.startsWith('--in-place=')
}

// Whether a command line writes anywhere: a WRITE_COMMANDS word (a direct write, the command
// xargs runs as in `xargs rm`, or a loop body as in `while read f; do rm …; done`), a find with
// one of its writing actions, or a sed that edits in place (`xargs -0 sed -i …` writes through
// the pipe; `-i` alone is also grep's flag, so it only counts in the segment that runs sed).
// A read-only find or gh read that names the personal skill folder stays read-only only when
// nothing in the same line writes (spec 044 R29-R30).
function segmentsWrite(segments) {
  const words = segments.flat()
  if (segments.some(runsWriteCommand)) return true
  if (words.some((w) => nameOf(w) === 'find') && words.some((w) => FIND_WRITE_ACTIONS.has(w))) return true
  return segments.some((segment) => {
    const unwrapped = dropWrappers(segment)
    if (unwrapped.length === 0) return false
    const runs = nameOf(unwrapped[0]) === 'xargs' ? unwrapped.slice(xargsRunsAt(unwrapped)) : unwrapped
    return runs.length > 0 && nameOf(runs[0]) === 'sed' && runs.some(isSedInPlace)
  })
}

// Whether a segment only reads: a find with none of its writing actions, or gh issue and gh pr. Such a segment
// names the personal skill folders only through its redirections: mentioning them in a read is not a skill install.
function isReadOnlySegment(named) {
  if (named.length === 0) return false
  if (named[0] === 'find') return !named.some((word) => FIND_WRITE_ACTIONS.has(word))
  return named[0] === 'gh' && (named[1] === 'issue' || named[1] === 'pr')
}

// The words of a segment after its wrappers, with a command run by its path read by its name, as collectWords
// reads them: `sudo find` and `/usr/bin/find` read as `find`.
function namedOf(segment) {
  const unwrapped = dropWrappers(segment)
  return unwrapped.length > 0 ? [nameOf(unwrapped[0]), ...unwrapped.slice(1)] : unwrapped
}

// Whether a segment only reads its input: a read-only find or gh read, or one of the known readers.
function isKnownReaderSegment(segment) {
  const named = namedOf(segment)
  if (named.length === 0) return false
  return isReadOnlySegment(named) || KNOWN_READERS.has(named[0])
}

// Whether any redirection of the line points at an empty or variable target: a target that is empty, or that
// holds `$` or a backtick. Such a target may name a protected path only at runtime (as in `> "$f"` or
// `> "$(find …)"`), so no find or gh read of the line is exempted.
function hasUnresolvedRedirect(segments) {
  for (const segment of segments) {
    for (const target of redirectTargets(segment)) {
      if (target === '' || target.includes('$') || target.includes('`')) return true
    }
  }
  return false
}

// The targets a segment can write: a read-only segment (a find with none of its writing actions, or gh issue
// and gh pr, read through its wrappers) contributes only its redirection targets, and only when nothing else
// in the line writes, every other segment of the line only reads, and no redirection of the line points at
// an empty or variable target; every other segment is read as writeTargets reads it.
function segmentTargets(segment, writes, segments = [], redirects = redirectTargets(segment), reads = false) {
  if (reads) return redirects
  const readOnly = !writes && isReadOnlySegment(namedOf(segment))
  const exempt = readOnly
    && segments.every((other) => other === segment || isKnownReaderSegment(other))
    && !hasUnresolvedRedirect(segments)
  if (exempt) return [...redirects, ...wrapperWrites(segment)]
  return writeTargets(segment, redirects)
}

// Limit A14 (spec 030): commands that assemble the personal skills path or an install at runtime (e.g. a script building
// ~/.agents/skills/ dynamically, or $X skills add) cannot be detected.
// Whether a segment is a skill install or writes into the owner's skill folders (spec 030 R25 R30, spec 044 R29-R30).
// The install is read from the words after the wrappers (named), so `CI=1 npx skills add`, `sudo npx ...` and
// `/usr/bin/npx ...` are the install of `npx skills add`. A call to aether-autonomy names the folders in its quotes
// without writing there: only its redirections count. A read-only find or gh read keeps that narrowed reading only
// when nothing else in the line writes (writes): piped through `xargs rm`, `xargs sed -i` or a `while` loop that
// removes, the found folder is written, so the whole line keeps the skill-install class. The file that a wrapper
// option writes (time -o FILE) is read there like a redirection.
function isSkillInstallSegment(words, named, here, env, writes = false) {
  const home = (env && env.HOME) || os.homedir()
  // A literal diary entry can describe a personal skill (#381). Accept only this complete,
  // static fs call. Dynamic destinations, expressions, more statements and redirects stay checked.
  if (words.length === 3 && words[0] === 'node' && words[1] === '-e' && literalDiaryEntry(words[2])) return false
  const naming = !writes && (isAutonomyCall(words, here) || isReadOnlySegment(named)) ? [...redirectTargets(words), ...wrapperWrites(words)] : writeTargets(words)
  if (naming.some((target) => isPersonalSkillPath(target, home))) return true
  return installClass(named.map(spelledWord).join(' '), { dataDir: getDataDir(env) }) === 'skill-install'
}

function literalDiaryEntry(program) {
  return /^\s*require\(\s*(['"])(?:node:)?fs\1\s*\)\.(?:appendFileSync|writeFileSync)\(\s*(['"])(?:\.\/)?\.aether\/autonomy\/auto-[\w-]+\/(?:diary|brief)\.md\2\s*,\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\)\s*;?\s*$/.test(program)
}

// Tidy deletions (spec 030 R38). aether:tidy orders these removals and renames: the old CLI's leftovers directly
// inside .aether/, any CLAUDE.md or AGENTS.md, and what is in the skills folders. collectWords reads each segment
// with the same wrappers, scripts and substitutions as every other class, so a wrapper's options or a shell's -c
// do not hide them.
const TIDY_COMMANDS = new Set(['rm', 'mv', 'rmdir', 'unlink'])
const TIDY_GIT_COMMANDS = new Set(['rm', 'mv'])
const TIDY_FILES = new Set(['CLAUDE.md', 'AGENTS.md'])
const TARGET_DIR_FLAGS = ['-t', '--target-directory']
const XARGS_VALUED = ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter',
  '--max-lines', '--max-args', '--max-procs', '--max-chars', '--process-slot-var']
const SKILLS_FOLDER = /(?:^|\/)\.(?:claude|agents)\/skills(?:\/|$)/
const SKILLS_PARENT = /(?:^|\/)\.(?:claude|agents)$/
// The arbitrary-prefix suffixes recognized by OLD_CLI_PATTERNS in tidy-detect.js.
const OLD_CLI_SUFFIXES = ['.draft.md', '.lock']

function isOldCliName(name) {
  return OLD_CLI_NAMES.includes(name) || OLD_CLI_PATTERNS.some((pattern) => pattern.test(name))
}

// Whether a filename glob can end with an old CLI suffix. Each leading component of the glob can be part of the
// arbitrary prefix; a character class stays one component. This avoids relying on one invented draft or lock name.
function oldCliPattern(name) {
  for (let i = 0; i < name.length; i++) {
    const re = new RegExp('^' + globPart(name.slice(i)) + '$')
    if (OLD_CLI_SUFFIXES.some((suffix) => re.test(suffix))) return true
    if (name[i] === '[') {
      const close = name.indexOf(']', i + 2)
      if (close >= 0) i = close
    }
  }
  return false
}

// Whether a candidate path relative to repository root or home matches a tidy target pattern.
function matchesTidyRelative(candidate) {
  const parts = candidate.split('/')
  // 1. Root tidy files: CLAUDE.md or AGENTS.md in repo root, or .claude / .agents parent
  if (parts.length === 1) {
    try {
      const re = new RegExp('^' + globPart(parts[0]) + '$')
      if (['CLAUDE.md', 'AGENTS.md', '.claude', '.agents'].some((t) => re.test(t))) return true
    } catch { return false }
    return false
  }
  // 2. Parents and skills under .claude or .agents
  try {
    const folderRe = new RegExp('^' + globPart(parts[0]) + '$')
    if (['.claude', '.agents'].some((t) => folderRe.test(t))) {
      if (parts.length === 2 && parts[1] === '*') return true
      const skillsRe = new RegExp('^' + globPart(parts[1]) + '$')
      if (skillsRe.test('skills')) return true
      return false
    }
  } catch { return false }
  // 3. Old CLI files directly under .aether
  try {
    const aetherRe = new RegExp('^' + globPart(parts[0]) + '$')
    if (parts.length === 2 && aetherRe.test('.aether')) {
      const fileRe = new RegExp('^' + globPart(parts[1]) + '$')
      if (OLD_CLI_NAMES.some((name) => fileRe.test(name))) return true
      if (oldCliPattern(parts[1])) return true
      return false
    }
  } catch { return false }
  return false
}

// Whether a path that a command names can reach one that aether:tidy orders removed or moved. Brace alternatives
// are normalized and resolved from cwd when known; glob components use the registry's pattern matcher.
function isTidyTarget(word, cwd, home) {
  const alternatives = braceAlternatives(word)
  if (alternatives.length !== 1 || alternatives[0] !== word) {
    return alternatives.some((alternative) => isTidyTarget(alternative, cwd, home))
  }
  const text = expandHome(word, home).replace(/\\/g, '/')
  const full = (cwd ? path.resolve(cwd, text) : path.posix.normalize(text)).split(path.sep).join('/')
  const name = path.posix.basename(full)
  const parent = path.posix.basename(path.posix.dirname(full))
  if (TIDY_FILES.has(name) || (parent === '.aether' && isOldCliName(name)) || SKILLS_FOLDER.test(full) || SKILLS_PARENT.test(full)) return true
  if (!/[*?[{]/.test(text)) return false

  const clean = text.replace(/\/+/g, '/').replace(/(^|\/)\.\//g, '$1')
  const candidates = []
  if (!path.posix.isAbsolute(clean)) {
    const rel = clean.replace(/^\.\//, '')
    candidates.push(rel)
    if (cwd && path.posix.basename(cwd) === '.aether' && !rel.startsWith('.aether')) {
      candidates.push(`.aether/${rel}`)
    }
    if (cwd && ['.claude', '.agents'].includes(path.posix.basename(cwd))) {
      candidates.push(`${path.posix.basename(cwd)}/${rel}`)
    }
  } else {
    if (cwd) {
      const relCwd = path.posix.relative(cwd.split(path.sep).join('/'), clean)
      if (!relCwd.startsWith('..')) candidates.push(relCwd)
    }
    if (home) {
      const relHome = path.posix.relative(home.split(path.sep).join('/'), clean)
      if (!relHome.startsWith('..')) candidates.push(relHome)
    }
    for (const prefix of ['.aether', '.agents', '.claude']) {
      const idx = clean.indexOf('/' + prefix + '/')
      if (idx !== -1) candidates.push(clean.slice(idx + 1))
      if (clean.endsWith('/' + prefix)) candidates.push(prefix)
    }
  }

  return candidates.some((candidate) => matchesTidyRelative(candidate))
}

// The operands of a command after its options. A "--" ends the options, and -t or --target-directory names its
// directory as an operand too, so that mv -t dir CLAUDE.md still names CLAUDE.md.
function operandsOf(args) {
  const operands = []
  let inOptions = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (inOptions && arg === '--') inOptions = false
    else if (inOptions && TARGET_DIR_FLAGS.includes(arg)) {
      if (i + 1 < args.length) operands.push(args[++i])
    } else if (inOptions && arg.startsWith('--target-directory=')) operands.push(arg.slice('--target-directory='.length))
    else if (!inOptions || !arg.startsWith('-')) operands.push(arg)
  }
  return operands.filter((arg) => arg !== '')
}

// The tidy targets among the operands of one command segment, in order. The words are past the wrappers and
// git's options, as collectWords leaves them; a git command counts only as git rm or git mv. find and xargs
// count only when their action removes or moves paths.
function tidyTargetsOf(command, cwd, home) {
  if (command[0] === 'find') {
    const deleting = command.includes('-delete') || command.some((word, i) =>
      (word === '-exec' || word === '-execdir') && TIDY_COMMANDS.has(nameOf(command[i + 1] || '')))
    if (!deleting) return []
    const targets = operandsOf(command.slice(1)).filter((word) => word !== '{}' && isTidyTarget(word, cwd, home))
    // A -name may match at any depth below a search root, including inside .aether or at a skills folder.
    const roots = []
    let index = 1
    while (index < command.length && ['-H', '-L', '-P'].includes(command[index])) index++
    while (index < command.length && !command[index].startsWith('-') && !['(', '!'].includes(command[index])) {
      roots.push(command[index++])
    }
    if (roots.length === 0) roots.push('.')
    for (; index < command.length; index++) {
      if (command[index] !== '-name' || index + 1 >= command.length) continue
      const name = command[++index]
      for (const root of roots) {
        const paths = [`${root}/${name}`, `${root}/.aether/${name}`, `${root}/.agents/${name}`]
        if (!targets.includes(name) && paths.some((candidate) => isTidyTarget(candidate, cwd, home))) targets.push(name)
      }
    }
    return targets
  }
  if (command[0] === 'xargs') {
    // Only the command xargs runs is a verb; an option value or an echo argument named rm is not.
    let index = 1
    while (index < command.length && command[index].startsWith('-')) {
      const option = command[index++]
      if (option === '--') break
      if (XARGS_VALUED.includes(option)) index++
    }
    if (!TIDY_COMMANDS.has(nameOf(command[index] || ''))) return []
    // Without a named operand, the input is a runtime-built path (A14), as with other guard classes.
    return operandsOf(command.slice(index + 1)).filter((word) => isTidyTarget(word, cwd, home))
  }
  const git = command[0] === 'git'
  const verb = git ? command[1] : command[0]
  if (!(git ? TIDY_GIT_COMMANDS.has(verb) : TIDY_COMMANDS.has(verb))) return []
  return operandsOf(command.slice(git ? 2 : 1)).filter((word) => isTidyTarget(word, cwd, home))
}

// Whether a Write leaves CLAUDE.md or AGENTS.md empty: its base name is one of them and its content is blank.
function emptiesTidyFile(input) {
  if (!input || input.tool_name !== 'Write' || !input.tool_input) return false
  const filePath = input.tool_input.file_path
  if (typeof filePath !== 'string') return false
  if (!TIDY_FILES.has(path.posix.basename(filePath.replace(/\\/g, '/')))) return false
  const content = input.tool_input.content
  return typeof content === 'string' && content.trim() === ''
}

// The tidy targets that a whole command line names, in order: the walk that irreversibleClasses makes.
function tidyTargetsIn(command, cwd, env = process.env) {
  const sequence = sequenceOf(cwd, (env && env.HOME) || os.homedir())
  collectCommand(command, 0, null, sequence, [], env)
  return sequence.targets
}

function trustedWrite(command, cwd = process.cwd(), env = process.env) {
  if (typeof command !== 'string') return null

  // A read-only line and an authorized aether-autonomy call still have their redirections examined: the words of the
  // call may name the list (a quote does), but an output written to the trusted file is a write.
  const segments = commandSegments(command)
  const writes = segmentsWrite(segments)
  const reads = (authorizedCall(command, cwd) && !command.includes('<<')) || lineOnlyReads(command)
  const redirects = resolvedRedirects(segments, writeRedirects)
  for (let k = 0; k < segments.length; k++) {
    for (const target of segmentTargets(segments[k], writes, segments, redirects[k], reads)) {
      if (isTrustedTarget(target, cwd, env)) return target
    }
  }
  return null
}

function recordAndDecide(items, { cwd, session, env = process.env }) {
  const { repoPaths } = require('./git.js')
  let paths
  try { paths = repoPaths(cwd) } catch { return null }
  const { check } = require('./autonomy.js')
  const { appendPending } = require('./pending.js')
  const { ensureExcluded } = require('./run.js')
  const mode = env.AETHER_IRREVERSIBLE === 'enforce' ? 'enforce' : 'log'
  let first = null
  for (const { cls, command } of items) {
    let granted = false
    try { granted = check(paths.mainRoot, cls, { session }) !== null } catch { /* malformed registry fails closed */ }
    if (granted) continue
    const entry = { time: Date.now(), session, class: cls, command, cwd, mode }
    let recorded = false
    try {
      ensureExcluded(paths.gitCommonDir)
      recorded = appendPending(paths.mainRoot, entry)
    } catch { /* a failed write must still deny in enforce mode */ }
    if (!recorded) {
      return mode === 'enforce' ? { reason: `Aether could not write the pending entry for this ${cls} command; the action stays denied.` } : null
    }
    if (first === null) first = cls
  }
  if (mode === 'log' || first === null) return null
  return { reason: `Aether added this ${first} command to the owner's list (.aether/pending.jsonl): it is irreversible and no grant covers it. Go on with the work that does not depend on it, and put it in your brief's "Espera tu sí".` }
}

// A Bash call: null to allow, or { reason } to deny.
function decideBash(input, env = process.env) {
  const command = input.tool_input?.command
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd()
  let mention
  try { mention = module.exports.protectedMention(command, cwd, input.agent_type) } catch { mention = 'the protected files' }
  if (mention) return { reason: `Aether's autonomy registry and run states are written only by aether-autonomy. Use \`aether-autonomy\` (grant, revoke, start, spend, end, quarantine) instead of editing ${mention}.` }
  const claudeConfig = claudeConfigWrite(command)
  if (claudeConfig) return { reason: `In Aether mode no agent writes Claude Code's settings or hooks (${claudeConfig}).` }
  const trustedMention = trustedWrite(command, cwd, env)
  if (trustedMention) return { reason: `The list of trusted skill authors is written only by aether-autonomy trust. Use \`aether-autonomy trust\` instead of editing ${trustedMention}.` }
  try {
    const classes = irreversibleClasses(command, cwd, env)
    if (!classes.length) return null
    const items = classes.map((cls) => ({ cls, command: redactCommand(command, cls) }))
    return recordAndDecide(items, { cwd, session: input.session_id, env })
  } catch { return null }
}

module.exports = { commandSegments, dropWrappers, nameOf, redirectTargets, decide, decideBash, emptiesTidyFile, irreversibleClass, irreversibleClasses, redactCommand, protectedMention, lineShape, tidyTargetsIn }
