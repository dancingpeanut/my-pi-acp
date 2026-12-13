import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, normalize, resolve } from 'node:path'

export type PlanExecutionMode = 'ask' | 'acceptEdits' | 'bypassPermissions' | 'plan'

export interface BashSafetyResult {
  safe: boolean
  reason?: string
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g

const SHELL_CONSTRUCT_PATTERN = /[;&`\n\r]|\$\(|\|\||<\(|>\(/

const SAFE_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:cat|head|tail|less|more|grep|rg|fd|find|ls|pwd|tree|eza|bat)\b/i,
  /^\s*(?:echo|printf|wc|sort|uniq|diff|jq|awk|cut|tr|column|nl)\b/i,
  /^\s*sed\s+-n\b/i,
  /^\s*(?:file|stat|du|df|which|whereis|where|type|printenv|uname|whoami|id|date|cal|uptime|ps|free)\b/i,
  /^\s*env\s*$/i,
  /^\s*git\s+(?:status|log|diff|show|rev-parse|ls-files|ls-tree|ls-remote)\b/i,
  /^\s*git\s+config\s+--get(?:-all|-regexp)?\b/i,
  /^\s*git\s+branch(?:\s*$|\s+(?:-[arv]+|--(?:list|all|remotes|show-current|contains|merged|no-merged))\b)/i,
  /^\s*git\s+remote(?:\s*$|\s+(?:-v|--verbose|show)\b)/i,
  /^\s*(?:Get-ChildItem|Get-Content|Select-String|Get-Location|Test-Path|Get-Item)\b/i,
  /^\s*npm\s+(?:list|ls|view|info|search|outdated|audit)\b/i,
  /^\s*yarn\s+(?:list|info|why|audit)\b/i,
  /^\s*node\s+(?:--version|-v)\s*$/i,
  /^\s*python[23]?\s+(?:--version|-V)\s*$/i
]

const UNSAFE_SEGMENT_FLAG_PATTERNS: readonly RegExp[] = [
  /^\s*find\b.*\s-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b/i,
  /^\s*fd\b.*(?:\s|^)(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)(?:\s|=|$)/,
  /^\s*rg\b.*(?:\s|^)--pre(?:\s|=|$)/i,
  /^\s*sort\b.*(?:\s|^)(?:-o\S*|-[a-zA-Z]*o(?:\s|$)|--(?:output|compress-program)(?:\s|=|$))/i,
  /^\s*awk\b.*(?:\bsystem\s*\(|\bgetline\b|\bprintf?\b[^;{}]*[>|]|(?:\s|^)(?:-i|--include)\b|\binplace\b)/i,
  /^\s*sed\b.*(?:\s|^)(?:-[^\s]*i|--in-place|-f|--file)(?:\s|=|$)/i,
  /^\s*sed\b.*(?:['"](?:[^'"]*[;\s0-9$,!])?(?:[wW]\s+\S|e(?:\s+[^'"]+|['"]|$))|['"][^'"]*\/[gimpx]*[ewW](?:\s+\S|[;\s}'"]|$)|(?:\s|^)-e(?:\s+|=)\S*\/[gimpx]*[ewW](?:\s|$))/,
  /^\s*git\b.*(?:\s|^)(?:--output(?:=|\s|$)|--ext-diff\b)/i,
  /^\s*git\s+branch\b.*(?:\s|^)(?:-[^\s]*[dDmMfMcC]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))\b/,
  /^\s*git\s+remote\b.*(?:\s|^)(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)\b/i,
  /^\s*git\s+config\b.*(?:\s|^)--(?:unset(?:-all)?|add|replace-all|rename-section|remove-section)\b/i,
  /^\s*npm\s+audit\b.*\bfix\b/i
]

/** Detect unquoted `>` / `>>` redirects while allowing `>` inside quoted search patterns (e.g. `rg "=>" src`). */
function hasUnquotedRedirect(command: string, backslashEscapes: boolean): boolean {
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (const ch of command) {
    if (escaped) {
      escaped = false
      continue
    }
    if (backslashEscapes && !inSingle && ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && ch === '>') {
      return true
    }
  }

  return false
}

/** Split on unquoted `|` so regex alternation inside quotes (e.g. `rg "a|b"`) stays intact. */
function splitUnquotedPipes(command: string, backslashEscapes: boolean): string[] {
  const segments: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  for (const ch of command) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (backslashEscapes && !inSingle && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble && ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }

  segments.push(current)
  return segments
}

export function checkPlanBashCommand(command: string): BashSafetyResult {
  const normalized = command.trim()
  if (!normalized) {
    return { safe: false, reason: 'Plan mode: empty bash command blocked.' }
  }

  if (SHELL_CONSTRUCT_PATTERN.test(command)) {
    return {
      safe: false,
      reason: 'Plan mode: shell constructs (;, &, &&, ||, <(, >(, backticks, $(...), newlines) are not allowed.'
    }
  }

  // Evaluate both POSIX (backslash-escaped) and PowerShell (literal backslash) quoting to fail closed.
  if (hasUnquotedRedirect(normalized, true) || hasUnquotedRedirect(normalized, false)) {
    return {
      safe: false,
      reason: 'Plan mode: file redirects (>, >>) are not allowed.'
    }
  }

  const segmentSets = [splitUnquotedPipes(normalized, true), splitUnquotedPipes(normalized, false)]
  for (const segments of segmentSets) {
    for (const segment of segments) {
      if (!segment.trim() || !SAFE_SEGMENT_PATTERNS.some(pattern => pattern.test(segment))) {
        return {
          safe: false,
          reason: `Plan mode: command not in read-only allowlist. Exit Plan mode to execute.\nBlocked: ${command}`
        }
      }
      if (UNSAFE_SEGMENT_FLAG_PATTERNS.some(pattern => pattern.test(segment))) {
        return {
          safe: false,
          reason: `Plan mode: mutating command or flag blocked. Exit Plan mode to make changes.\nBlocked: ${command}`
        }
      }
    }
  }

  return { safe: true }
}

function expandTildePath(rawPath: string, homeDir: string): string {
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homeDir, rawPath.slice(2))
  }
  return rawPath
}

function sanitizeFileStem(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/\.md$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
}

function resolveWithRealpath(absPath: string): string {
  const normalized = normalize(absPath)
  try {
    return normalize(realpathSync(normalized))
  } catch {
    const trailingSegments: string[] = []
    let cursor = normalized

    while (true) {
      const parent = dirname(cursor)
      if (parent === cursor) break
      trailingSegments.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''))
      cursor = parent
      try {
        const resolvedParent = realpathSync(cursor)
        return normalize(join(resolvedParent, ...trailingSegments))
      } catch {
        // Walk up until an existing ancestor (e.g. home dir or workspace root) can be resolved.
      }
    }

    return normalized
  }
}

function isFilesystemRoot(absPath: string): boolean {
  const norm = normalize(absPath)
  return dirname(norm) === norm
}

function normalizeComparablePath(absPath: string, platform: NodeJS.Platform = process.platform): string {
  const slashes = absPath.replace(/\\/g, '/')
  if (platform === 'win32') {
    const lower = slashes.toLowerCase()
    if (/^[a-z]:\/$/.test(lower)) return lower
    return lower.replace(/\/+$/, '') || '/'
  }
  return slashes === '/' ? '/' : slashes.replace(/\/+$/, '') || '/'
}

function stripMatchingOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function resolvePlanDir(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
  const overrideDir = env.PI_ACP_PLANS_DIR?.trim()
  if (overrideDir) {
    return resolve(expandTildePath(overrideDir, homeDir))
  }

  const codingAgentDir = env.PI_CODING_AGENT_DIR?.trim()
  if (codingAgentDir) {
    return join(resolve(expandTildePath(codingAgentDir, homeDir)), 'plans')
  }

  return join(homeDir, '.pi', 'agent', 'plans')
}

export function buildPlanFilePath(
  sessionId: string | undefined,
  opts?: {
    plansDir?: string
    env?: NodeJS.ProcessEnv
    homeDir?: string
    fallbackId?: string
  }
): string {
  const plansDir = opts?.plansDir ?? resolvePlanDir(opts?.env, opts?.homeDir)
  const stem = sanitizeFileStem(sessionId) || sanitizeFileStem(opts?.fallbackId) || `plan-${randomUUID()}`
  return join(plansDir, `${stem}.md`)
}

/** Mirror Pi's path normalization (`@` prefix, unicode spaces, `~`, Git Bash `/c/...`, cwd-relative) plus symlink resolution. */
export function normalizeToolTargetPath(
  rawPath: string,
  cwd: string,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform
): string {
  let cleaned = rawPath.trim().replace(UNICODE_SPACES, ' ')
  if (cleaned.startsWith('@')) {
    cleaned = cleaned.slice(1)
  }
  cleaned = expandTildePath(cleaned, homeDir)
  if (platform === 'win32') {
    const msysMatch = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(cleaned)
    if (msysMatch) {
      cleaned = `${msysMatch[1].toUpperCase()}:/${msysMatch[2] ?? ''}`
    }
  }
  const absolute = isAbsolute(cleaned) ? normalize(cleaned) : resolve(cwd, cleaned)
  return resolveWithRealpath(absolute)
}

export function isSameResolvedPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizeComparablePath(a, platform) === normalizeComparablePath(b, platform)
}

export function isPathWithinDir(
  targetPath: string,
  dirPath: string,
  cwd: string,
  opts?: { homeDir?: string; platform?: NodeJS.Platform }
): boolean {
  if (!targetPath.trim() || !dirPath.trim()) return false

  const homeDir = opts?.homeDir ?? homedir()
  const platform = opts?.platform ?? process.platform
  const target = normalizeComparablePath(normalizeToolTargetPath(targetPath, cwd, homeDir, platform), platform)
  const dir = normalizeComparablePath(normalizeToolTargetPath(dirPath, cwd, homeDir, platform), platform)

  if (target === dir) return true
  const prefix = dir.endsWith('/') ? dir : `${dir}/`
  return target.startsWith(prefix)
}

export function isPlanFilePath(
  inputPath: string,
  planFilePath: string,
  cwd: string,
  opts?: { homeDir?: string; platform?: NodeJS.Platform }
): boolean {
  if (!inputPath.trim() || !planFilePath.trim()) return false

  const homeDir = opts?.homeDir ?? homedir()
  const platform = opts?.platform ?? process.platform
  const target = normalizeToolTargetPath(inputPath, cwd, homeDir, platform)
  const plan = normalizeToolTargetPath(planFilePath, cwd, homeDir, platform)
  return isSameResolvedPath(target, plan, platform)
}

export function resolveAllowedDirsFromEnv(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { homeDir?: string; platform?: NodeJS.Platform; delimiter?: string }
): string[] {
  const raw = env.PI_ACP_ALLOWED_DIRS?.trim()
  if (!raw) return []

  const homeDir = opts?.homeDir ?? homedir()
  const platform = opts?.platform ?? process.platform
  const sep = opts?.delimiter ?? delimiter
  const seen = new Set<string>()
  const dirs: string[] = []

  for (const part of raw.split(sep)) {
    const cleaned = stripMatchingOuterQuotes(part)
    if (!cleaned) continue
    const resolved = normalizeToolTargetPath(cleaned, cwd, homeDir, platform)
    const key = normalizeComparablePath(resolved, platform)
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(resolved)
  }

  return dirs
}

export interface WorkspaceAccessOptions {
  cwd: string
  allowedDirs?: readonly string[]
  planFilePath?: string
  sessionFilePath?: string
  allowSessionFile?: boolean
  homeDir?: string
  platform?: NodeJS.Platform
}

export interface WorkspacePathCheckResult {
  allowed: boolean
  resolvedPath: string
  suggestedDir: string | null
}

export function checkWorkspacePathAccess(inputPath: string, opts: WorkspaceAccessOptions): WorkspacePathCheckResult {
  const homeDir = opts.homeDir ?? homedir()
  const platform = opts.platform ?? process.platform
  const resolvedPath = normalizeToolTargetPath(inputPath, opts.cwd, homeDir, platform)
  const pathOpts = { homeDir, platform }

  if (isPathWithinDir(resolvedPath, opts.cwd, opts.cwd, pathOpts)) {
    return { allowed: true, resolvedPath, suggestedDir: null }
  }

  for (const dir of opts.allowedDirs ?? []) {
    if (isPathWithinDir(resolvedPath, dir, opts.cwd, pathOpts)) {
      return { allowed: true, resolvedPath, suggestedDir: null }
    }
  }

  if (opts.planFilePath && isPlanFilePath(resolvedPath, opts.planFilePath, opts.cwd, pathOpts)) {
    return { allowed: true, resolvedPath, suggestedDir: null }
  }

  if (
    opts.allowSessionFile !== false &&
    opts.sessionFilePath &&
    isPlanFilePath(resolvedPath, opts.sessionFilePath, opts.cwd, pathOpts)
  ) {
    return { allowed: true, resolvedPath, suggestedDir: null }
  }

  let candidate = dirname(resolvedPath)
  try {
    if (statSync(resolvedPath).isDirectory()) {
      candidate = resolvedPath
    }
  } catch {
    // Non-existent path defaults to its parent directory.
  }

  return {
    allowed: false,
    resolvedPath,
    suggestedDir: isFilesystemRoot(candidate) ? null : candidate
  }
}

const VIRTUAL_DEVICE_PATHS = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/zero'])

const SEARCH_PATTERN_COMMANDS = new Set(['grep', 'rg', 'select-string'])
const SEARCH_VALUE_FLAGS = new Set([
  '-g',
  '--glob',
  '--iglob',
  '-t',
  '--type',
  '-T',
  '--type-not',
  '-m',
  '--max-count',
  '-A',
  '--after-context',
  '-B',
  '--before-context',
  '-C',
  '--context',
  '-d',
  '--max-depth',
  '--color',
  '--encoding',
  '-E',
  '-j',
  '--threads',
  '--sort',
  '--sortr',
  '-M',
  '--max-columns'
])
const DELIMITER_VALUE_FLAGS = new Set(['-d', '-t', '--delimiter', '--output-delimiter'])
const DELIMITER_FLAG_COMMANDS = new Set(['cut', 'sort', 'column'])

function splitShellSegmentsTokens(command: string, backslashEscapes: boolean): string[][] {
  const segments: string[][] = []
  let tokens: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false

  const flushToken = () => {
    if (current.length > 0) {
      tokens.push(current)
      current = ''
    }
  }

  const flushSegment = () => {
    flushToken()
    if (tokens.length > 0) {
      segments.push(tokens)
      tokens = []
    }
  }

  for (const ch of command) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (backslashEscapes && !inSingle && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      current += ch
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      current += ch
      continue
    }
    if (!inSingle && !inDouble) {
      if (
        ch === ';' ||
        ch === '&' ||
        ch === '|' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '`' ||
        ch === '(' ||
        ch === ')'
      ) {
        flushSegment()
        continue
      }
      if (/\s/.test(ch) || ch === '<' || ch === '>' || ch === '{' || ch === '}') {
        flushToken()
        continue
      }
    }
    current += ch
  }

  flushSegment()
  return segments
}

function isExplicitPathCandidate(token: string, platform: NodeJS.Platform): boolean {
  if (!token) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /^git@/i.test(token)) return false
  if (VIRTUAL_DEVICE_PATHS.has(token)) return false

  if (token === '~' || token.startsWith('~/') || token.startsWith('~\\')) return true
  if (token === '..' || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token)) return true
  if (/^[a-zA-Z]:[\\/]/.test(token) || /^\\\\[^\\]+\\/.test(token)) return true

  if (token.startsWith('/')) {
    return platform === 'win32' ? token.indexOf('/', 1) !== -1 : true
  }

  return false
}

function extractSegmentPathCandidates(tokens: readonly string[], platform: NodeJS.Platform): string[] {
  if (tokens.length === 0) return []
  const cmdName = basename(stripMatchingOuterQuotes(tokens[0]).replace(/\\/g, '/'))
    .replace(/\.exe$/i, '')
    .toLowerCase()

  if (cmdName === 'tr') return []

  const isSearchCmd = SEARCH_PATTERN_COMMANDS.has(cmdName)
  const isSedCmd = cmdName === 'sed'
  const isAwkCmd = cmdName === 'awk' || cmdName === 'gawk' || cmdName === 'mawk' || cmdName === 'nawk'
  const usesDelimiterFlag = DELIMITER_FLAG_COMMANDS.has(cmdName)

  const hasExplicitScriptOrPattern =
    (isSearchCmd &&
      tokens.slice(1).some(t => {
        const s = stripMatchingOuterQuotes(t)
        return (
          /^(?:-e|--regexp|-pattern)(?:=|$)/i.test(s) ||
          (cmdName !== 'select-string' && /^-[a-zA-Z]*e$/.test(s)) ||
          /^(?:-f|--file)(?:=|$)/i.test(s)
        )
      })) ||
    (isSedCmd &&
      tokens.slice(1).some(t => {
        const s = stripMatchingOuterQuotes(t)
        return /^(?:-e|--expression|-f|--file)(?:=|$)/.test(s) || /^-e.+/.test(s)
      })) ||
    (isAwkCmd && tokens.slice(1).some(t => /^(?:-f|--file)(?:=|$)/.test(stripMatchingOuterQuotes(t))))

  let consumedPositionalScriptOrPattern = false
  let nextIsExplicitPath = false
  const candidates: string[] = []

  for (let i = 1; i < tokens.length; i++) {
    const rawTok = tokens[i]
    const tok = stripMatchingOuterQuotes(rawTok)
    if (!tok) continue

    if (isSearchCmd && !nextIsExplicitPath) {
      if (/^(?:-e|--regexp|-pattern)$/i.test(tok) || (cmdName !== 'select-string' && /^-[a-zA-Z]*e$/.test(tok))) {
        i++
        continue
      }
      if (/^(?:-e|--regexp|-pattern)=/i.test(tok)) {
        continue
      }
      if (/^(?:-f|--file|-path|-literalpath)$/i.test(tok)) {
        nextIsExplicitPath = true
        continue
      }
      if (/^(?:-f|--file|-path|-literalpath)=/i.test(tok)) {
        // Path value on `=`, handled below.
      } else if (SEARCH_VALUE_FLAGS.has(tok)) {
        i++
        continue
      }
    } else if (isSedCmd && !nextIsExplicitPath) {
      if (tok === '-e' || tok === '--expression') {
        i++
        continue
      }
      if (/^(?:-e|--expression)=/.test(tok) || /^-e.+/.test(tok)) {
        continue
      }
      if (tok === '-f' || tok === '--file') {
        nextIsExplicitPath = true
        continue
      }
    } else if (isAwkCmd && !nextIsExplicitPath) {
      if (tok === '-F' || tok === '--field-separator' || tok === '-v' || tok === '--assign') {
        i++
        continue
      }
      if (tok === '-f' || tok === '--file') {
        nextIsExplicitPath = true
        continue
      }
    } else if (usesDelimiterFlag && !nextIsExplicitPath && DELIMITER_VALUE_FLAGS.has(tok)) {
      i++
      continue
    }

    if (tok.startsWith('-')) {
      nextIsExplicitPath = false
      const eqIdx = tok.indexOf('=')
      if (eqIdx > 0) {
        const value = stripMatchingOuterQuotes(tok.slice(eqIdx + 1))
        const pathArg = value.startsWith('@') ? value.slice(1) : value
        if (isExplicitPathCandidate(pathArg, platform)) {
          candidates.push(pathArg)
        }
      }
      continue
    }

    if (
      !nextIsExplicitPath &&
      (isSearchCmd || isSedCmd || isAwkCmd) &&
      !hasExplicitScriptOrPattern &&
      !consumedPositionalScriptOrPattern
    ) {
      consumedPositionalScriptOrPattern = true
      continue
    }

    nextIsExplicitPath = false
    const pathArg = tok.startsWith('@') ? tok.slice(1) : tok
    if (isExplicitPathCandidate(pathArg, platform)) {
      candidates.push(pathArg)
    }
  }

  return candidates
}

export function findExternalPathInShellCommand(
  command: string,
  opts: WorkspaceAccessOptions
): WorkspacePathCheckResult | null {
  if (!command.trim()) return null
  const platform = opts.platform ?? process.platform

  for (const backslashEscapes of [true, false]) {
    const segments = splitShellSegmentsTokens(command, backslashEscapes)
    for (const tokens of segments) {
      for (const candidate of extractSegmentPathCandidates(tokens, platform)) {
        const check = checkWorkspacePathAccess(candidate, opts)
        if (!check.allowed) {
          return check
        }
      }
    }
  }

  return null
}

export function buildPlanModeReminder(opts: { planFilePath: string; planExists: boolean; sparse?: boolean }): string {
  const fileState = opts.planExists
    ? `A plan file already exists at \`${opts.planFilePath}\` — you can read it and update it with \`write\` or \`edit\`.`
    : `No plan file exists yet — write your plan to \`${opts.planFilePath}\` using \`write\`.`

  if (opts.sparse) {
    return `[PLAN MODE ACTIVE]
You are still in Plan mode.
- Read-only workspace inspection only; do NOT edit workspace files.
- Plan file exception: you may write or edit ONLY \`${opts.planFilePath}\` (${opts.planExists ? 'exists' : 'not yet created'}).
- If requirements are unclear, call \`ask_user_question\`. Otherwise finalize \`${opts.planFilePath}\` and call \`exit_plan_mode\` for user approval. Do NOT ask for approval in plain text or stop without calling one of those two tools.`
  }

  return `[PLAN MODE ACTIVE]
You are in read-only Plan mode.

Plan file: \`${opts.planFilePath}\`
${fileState}

Restrictions:
- Do NOT modify any workspace files or system state. \`write\` and \`edit\` are allowed ONLY on \`${opts.planFilePath}\` and are blocked everywhere else.
- \`bash\` / \`powershell\` are restricted to read-only inspection commands.

Workflow:
1. Explore the codebase with read-only tools as needed (for non-coding requests, inspect context only if relevant).
2. If key requirements, scope, or preferences are ambiguous, call \`ask_user_question\` to clarify with structured choices before finalizing the plan.
3. Save the complete, concise plan into \`${opts.planFilePath}\` using \`write\` (or \`edit\` to refine an existing plan). Include Context, concrete Steps (or itinerary/details), and Verification where applicable.
4. Once \`${opts.planFilePath}\` is saved and ready for review, call \`exit_plan_mode\` to request user approval and choose an execution mode.

Critical turn-ending rule:
- Do NOT ask "Should I proceed?" or request plan approval in plain text.
- Your Plan-mode turn must end by calling either \`ask_user_question\` (when clarification is needed) or \`exit_plan_mode\` (once the plan in \`${opts.planFilePath}\` is ready for approval). Do not stop with only plain text.`
}

export function buildBypassTransitionReminder(
  planFilePath?: string,
  nextMode: 'ask' | 'acceptEdits' | 'bypassPermissions' = 'bypassPermissions'
): string {
  const planNote = planFilePath
    ? `\nIf a plan was previously drafted at \`${planFilePath}\`, you may read it for reference while executing the user's request.`
    : ''

  const modeLine =
    nextMode === 'ask'
      ? 'Plan mode is now off and Ask mode is active. Workspace reads are auto-allowed; file edits, mutating commands, and external paths require user confirmation.'
      : nextMode === 'acceptEdits'
        ? 'Plan mode is now off and Accept Edits mode is active. Workspace file reads and edits are auto-allowed; mutating shell commands and external paths require confirmation.'
        : 'Plan mode is now off and Bypass Permissions mode is active. You have full access to all tools, commands, and paths again.'

  return `[PLAN MODE EXITED]
${modeLine}${planNote}
Note: Any earlier [PLAN MODE ACTIVE] instructions in this conversation are no longer in effect.`
}

const PLAN_SECTION_HEADER =
  /^(?:\s*(#{1,6})\s*|\s*)(?:\*{1,2})?(?:(?:[一二三四五六七八九十]+|\d+)(?:[.、]\s*))?(?:Implementation Plan|Action Plan|Plan|Steps|实施步骤|执行步骤|行动计划|每日行程|行程安排|总体方案|计划|方案|步骤)(?:\*{1,2})?\s*[:：]?\s*$/gim
const ANY_HEADING = /^(#{1,6})\s+/gm
const PLAN_ITEM = /^\s*(?:\d+(?:[.)]\s+|、\s*)|[-*•]\s+)(.+)$/gm

export function extractPlanSteps(text: string): string[] {
  const headers = [...text.matchAll(PLAN_SECTION_HEADER)]
  if (headers.length === 0) return []

  const lastHeader = headers[headers.length - 1]
  const headerLevel = lastHeader[1]?.length ?? 0
  const start = (lastHeader.index ?? 0) + lastHeader[0].length
  let section = text.slice(start)

  ANY_HEADING.lastIndex = 0
  let headingMatch: RegExpExecArray | null
  while ((headingMatch = ANY_HEADING.exec(section)) !== null) {
    const level = headingMatch[1].length
    if (headerLevel === 0 || level <= headerLevel) {
      section = section.slice(0, headingMatch.index)
      break
    }
  }

  const steps: string[] = []
  for (const match of section.matchAll(PLAN_ITEM)) {
    const cleaned = match[1]
      .replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*{1,2}$/, '')
      .replace(/\s+/g, ' ')
      .trim()

    if (cleaned.length > 2 && !cleaned.startsWith('/') && !cleaned.startsWith('-')) {
      steps.push(cleaned)
    }
  }

  return steps
}
