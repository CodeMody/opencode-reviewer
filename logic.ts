import path from "node:path"
import { tmpdir } from "node:os"

// ---------------------------------------------------------------------------
// opencode-reviewer: pure logic module.
//
// Everything in here is side-effect-free (or talks only to the OpenAI-compatible
// server's HTTP API via fetch) and MUST NOT import @opencode/plugin — that keeps
// it unit-testable with the plain node test runner (node --test
// tests/*.test.ts). index.ts imports from here; runtime behavior is unchanged.
// ---------------------------------------------------------------------------

export interface ServerModel {
  id: string
  status?: { value?: string }
  context_length?: number
  meta?: { n_ctx?: number }
  reasoning?: { supported_efforts?: string[]; default_effort?: string }
}

export interface CatalogModel {
  id?: string
  modelID?: string
  providerID?: string
  name?: string
  // Provider-option passthroughs; reasoningEffort is the effort key the
  // context hook writes (see index.ts). settings/variants are open records.
  settings?: { reasoningEffort?: string; [key: string]: unknown }
  capabilities?: { reasoning?: { supported?: boolean; effort?: string[] } | boolean; [key: string]: unknown }
  variants?: Array<{ id?: string; settings?: { reasoningEffort?: string; [key: string]: unknown } }>
}

export interface Candidate {
  server: ServerModel
  catalogId?: string
  catalogName?: string
  /** OpenCode provider that serves this candidate; set only for catalog-backed candidates. */
  providerID?: string
}

export const DEFAULT_BASE_URL = "http://127.0.0.1:8080"
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000 // 30 min backstop
export const WAIT_FOR_IDLE_MS = 2 * 60 * 1000 // max wait for other sessions to finish
export const POLL_INTERVAL_MS = 2000

// Highest-first preference list used to rank supported efforts.
export const EFFORT_PREFERENCE = ["xhigh", "max", "high", "medium", "low", "minimal", "none"]

// Every review runs at this effort by default — regardless of which model is
// picked as reviewer — unless the caller passes an explicit one or the model
// cannot provide it (then the closest supported effort wins, and the review
// result says so).
export const DEFAULT_REVIEW_EFFORT = "high"

// Allow-list, not deny-list: OpenCode evaluates permission rules last-match-wins
// (and session rules are appended after agent rules), so denying "*" first and
// then allowing specific actions makes EVERYTHING else denied — including
// mutating actions a deny-list would miss (execute/code-mode, patch, write, ...).
// Action names verified against the OpenCode 2.6 permission schema and the
// built-in explore agent, which uses this exact deny-first pattern.
const SECRET_DENY_RESOURCES = [
  "*.env",
  "*.env.*",
  // Credential and secret files: private keys, SSH material, cloud/GPG state
  // directories, and credential stores. Deliberately narrow — ordinary source
  // files must stay readable.
  "*.pem",
  "*.key",
  "*id_rsa*",
  "*id_ed25519*",
  "*.ssh/*",
  "*.aws/*",
  "*.gnupg/*",
  "*credentials*",
] as const

function secretDenyRules(action: "read" | "grep" | "glob") {
  return SECRET_DENY_RESOURCES.map((resource) => ({ action, resource, effect: "deny" as const }))
}

export const READ_ONLY_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" as const },
  { action: "read", resource: "*", effect: "allow" as const },
  { action: "glob", resource: "*", effect: "allow" as const },
  { action: "grep", resource: "*", effect: "allow" as const },
  // No external_directory allowance: the reviewer works inside the project and
  // the review task supplies the file list, so reads outside the workspace
  // stay denied by the deny-first default.
  // Session rules evaluate AFTER agent rules (last match wins), so the agent
  // file's .env protections would be re-overridden by the broad allows above.
  // Mirror the secret denies for every content/path search action, not just
  // read: grep and glob must not become a side channel around those rules.
  // Every deny rule comes AFTER the broad allows so last-match-wins keeps it
  // effective. The example-template allows are restored last for each action.
  ...secretDenyRules("read"),
  ...secretDenyRules("grep"),
  ...secretDenyRules("glob"),
  { action: "grep", resource: "*.env.example", effect: "allow" as const },
  { action: "glob", resource: "*.env.example", effect: "allow" as const },
  { action: "read", resource: "*.env.example", effect: "allow" as const },
]

export const FALLBACK_RUBRIC =
  "Rubric: correctness bugs, security issues, performance problems, maintainability, missing/weak tests. " +
  "Output a structured list; each finding: severity (critical/major/minor/nit), location (file:line), " +
  "issue (1-2 sentences), suggested fix (1-2 sentences). Order by severity, critical first. " +
  "If there are no issues, state that explicitly."

export const REVIEW_COMMAND_MARKER = "/review"

// Closest effort to `target` in `efforts`, ranked by EFFORT_PREFERENCE
// distance. An unknown target or an entirely unrankable pool has no safe
// fallback: return undefined so the caller fails closed instead of inventing
// an effort. Ties prefer the LOWER effort (later in the highest-first list) —
// reviews default to a toned-down effort.
export function closestEffort(target: string, efforts: string[]): string | undefined {
  if (efforts.length === 0) return undefined
  const targetIdx = EFFORT_PREFERENCE.indexOf(target)
  if (targetIdx < 0) return undefined
  if (efforts.includes(target)) return target
  const ranked = efforts
    .map((e) => ({ e, idx: EFFORT_PREFERENCE.indexOf(e) }))
    .filter((x) => x.idx >= 0)
  if (ranked.length === 0) return undefined
  let best = ranked[0]
  for (const x of ranked.slice(1)) {
    const d = Math.abs(x.idx - targetIdx)
    const bestD = Math.abs(best.idx - targetIdx)
    if (d < bestD || (d === bestD && x.idx > best.idx)) best = x
  }
  return best.e
}

// Default review effort for a model: DEFAULT_REVIEW_EFFORT when supported,
// else the closest supported effort. The server's supported_efforts are
// authoritative; the catalog entry's reasoningEffort settings are consulted
// only when the server reports none. Undefined when neither reports any
// effort (the caller fails closed).
export function resolveReviewEffort(
  server: ServerModel,
  catalogEntry: CatalogModel | undefined,
  target: string = DEFAULT_REVIEW_EFFORT,
): string | undefined {
  const serverEfforts = serverEffortList(server)
  const pool = serverEfforts.length > 0 ? serverEfforts : catalogEffortList(catalogEntry)
  return closestEffort(target, pool)
}

// Effort values the server reports for a model (may be empty).
export function serverEffortList(model: ServerModel): string[] {
  const efforts = model.reasoning?.supported_efforts
  return Array.isArray(efforts) ? efforts.filter((e) => typeof e === "string" && e) : []
}

// Effort values a catalog entry exposes: variants[].settings.reasoningEffort,
// settings.reasoningEffort, or capabilities.reasoning.effort. Used as the
// fallback when the server reports no supported_efforts.
export function catalogEffortList(entry: CatalogModel | undefined): string[] {
  if (!entry) return []
  const efforts: string[] = []
  for (const v of entry.variants ?? []) {
    const e = v?.settings?.reasoningEffort
    if (typeof e === "string" && e) efforts.push(e)
  }
  const top = entry.settings?.reasoningEffort
  if (typeof top === "string" && top) efforts.push(top)
  const cap = entry.capabilities?.reasoning
  if (cap && typeof cap === "object" && Array.isArray(cap.effort)) {
    for (const e of cap.effort) if (typeof e === "string" && e) efforts.push(e)
  }
  return efforts
}

export async function fetchModels(baseURL: string, signal?: AbortSignal, apiKey?: string): Promise<ServerModel[]> {
  const headers: Record<string, string> = {}
  const key = apiKey ?? process.env.OPENCODE_REVIEWER_API_KEY
  if (key) headers.Authorization = `Bearer ${key}`
  const res = await fetch(`${baseURL}/v1/models`, { headers, signal })
  if (!res.ok) throw new Error(`server /v1/models returned HTTP ${res.status}`)
  const json: unknown = await res.json()
  // Validate the payload shape before returning: callers assume the result is
  // an array of model objects with string ids (flatMap/ID handling downstream).
  // A malformed payload must fail here, with a descriptive error, instead of
  // crashing outside the fetch error handler.
  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
  if (!isPlainObject(json)) throw new Error("server /v1/models returned a malformed payload")
  const raw = "data" in json ? json.data : "models" in json ? json.models : undefined
  if (raw === undefined) return [] // neither field present: an empty model list
  if (!Array.isArray(raw)) throw new Error("server /v1/models returned a malformed payload")
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.id !== "string") {
      throw new Error("server /v1/models returned a malformed payload")
    }
  }
  return raw as ServerModel[]
}

export function buildCandidates(serverModels: ServerModel[], catalog: CatalogModel[]): Candidate[] {
  // A wire modelID can be shared by multiple catalog entries (for example,
  // different context limits). Keep every entry as a separate candidate so
  // matchCandidates returns an ambiguity instead of silently using the last
  // entry in the catalog.
  const byWire = new Map<string, CatalogModel[]>()
  for (const m of catalog) {
    if (typeof m.modelID !== "string") continue
    const key = m.modelID.toLowerCase()
    const entries = byWire.get(key) ?? []
    entries.push(m)
    byWire.set(key, entries)
  }
  return serverModels.flatMap((server) => {
    const entries = byWire.get(server.id.toLowerCase()) ?? []
    if (entries.length === 0) return [{ server }]
    return entries.map((entry) => ({
      server,
      catalogId: entry.id,
      catalogName: entry.name,
      providerID: entry.providerID,
    }))
  })
}

export function candidateFields(c: Candidate): string[] {
  return [c.server.id, c.catalogId ?? "", c.catalogName ?? ""]
    .filter(Boolean)
    .map((s) => s.toLowerCase())
}

export function describeCandidate(c: Candidate): string {
  return `${c.server.id}${c.catalogId ? ` (opencode: ${c.catalogId})` : " (not configured)"} ` +
    `[${c.server.status?.value ?? "?"}]`
}

// Returns ALL plausible matches, most-preferred strategy first. The caller
// decides: one match = use it; several = disambiguate (never pick silently).
export function matchCandidates(candidates: Candidate[], query: string): Candidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  // An exact catalog ID is more specific than a shared server wire ID or name.
  // Keep all exact catalog-ID matches so duplicate IDs remain ambiguous.
  const exactCatalog = candidates.filter((c) => c.catalogId?.toLowerCase() === q)
  if (exactCatalog.length > 0) return exactCatalog
  // exact field match — preferred; unambiguous unless two candidates share a field
  const exact = candidates.filter((c) => candidateFields(c).includes(q))
  if (exact.length > 0) return exact
  // query contains a field (e.g. full wire id or display name typed loosely)
  const contains = candidates.filter((c) => candidateFields(c).some((f) => f.includes(q)))
  if (contains.length > 0) return contains
  // field contained in query (e.g. "review with beta 13b chat please")
  const contained = candidates.filter((c) => candidateFields(c).some((f) => f.length >= 4 && q.includes(f)))
  if (contained.length > 0) return contained
  // token-overlap scoring: "beta 13 chat" -> Beta-13B-Chat
  const qTokens = q.split(/[^a-z0-9]+/).filter(Boolean)
  const scored: Array<{ c: Candidate; score: number }> = []
  for (const c of candidates) {
    const tokens = candidateFields(c).flatMap((f) => f.split(/[^a-z0-9]+/)).filter(Boolean)
    const score = qTokens.filter((t) => tokens.some((tk) => tk.startsWith(t) || t.startsWith(tk))).length
    if (score > 0) scored.push({ c, score })
  }
  if (scored.length === 0) return []
  const bestScore = Math.max(...scored.map((s) => s.score))
  // ties are ambiguous too — return every candidate at the best score
  return scored.filter((s) => s.score === bestScore).map((s) => s.c)
}

// Assistant messages: { type: "assistant", content: Array<{ type: "text"|"reasoning"|tool, text? }> }
export function extractLastAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, any>
    if (m?.type !== "assistant") continue
    const content = Array.isArray(m.content) ? m.content : []
    const texts: string[] = []
    for (const c of content) {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) texts.push(c.text)
    }
    if (texts.length > 0) return texts.join("\n\n")
  }
  return ""
}

// --- Session work digest ----------------------------------------------------
// The digest collects the CALLER session's and descendants' changed files so
// the reviewer can review what the session actually did, not a blind scan of
// the project directory. Legacy request/task fields are retained for work
// detection, but buildReviewTask never includes them. Best-effort on errors; an
// EMPTY digest means no session work was detected — the review is then NOT
// started (no blind directory-scan fallback).

function metadataCommandName(value: unknown): string | undefined {
  if (typeof value === "string") {
    const name = value.trim().replace(/^\//, "")
    return name || undefined
  }
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  return metadataCommandName(record.name ?? record.command)
}

// OpenCode command messages can contain either the original slash command or
// an expanded command template plus command metadata. Only recognize those
// structured forms (and a leading slash command in the original/display text);
// ordinary prose mentioning a "review tool" is still a real user request.
function isReviewCommandMessage(message: any): boolean {
  const metadata = message?.metadata
  if (metadata && typeof metadata === "object") {
    if (metadataCommandName(metadata.command) === REVIEW_COMMAND_MARKER.slice(1)) return true
    if (metadata.type === "command" && metadataCommandName(metadata.name) === REVIEW_COMMAND_MARKER.slice(1)) {
      return true
    }
  }
  const originalText = metadata && typeof metadata.displayText === "string" ? metadata.displayText : message?.text
  if (typeof originalText !== "string") return false
  const match = originalText.trim().match(/^\/([^\s/]+)(?:\s|$)/)
  return match?.[1] === REVIEW_COMMAND_MARKER.slice(1)
}

// Limits are optional for legacy callers. The digest uses the unbounded defaults;
// reviewer prompts never include these fields, so no history is truncated there.
export function collectUserTexts(
  messages: readonly any[],
  maxTotal: number = Number.POSITIVE_INFINITY,
  perMsg: number = Number.POSITIVE_INFINITY,
): string[] {
  const out: string[] = []
  let total = 0
  for (const m of messages) {
    if (m?.type !== "user" || typeof m.text !== "string") continue
    if (isReviewCommandMessage(m)) continue // command invocation, not work history
    const t = m.text.trim().replace(/\s+/g, " ")
    if (!t) continue
    const cut = t.length > perMsg ? `${t.slice(0, perMsg)}…` : t
    out.push(cut)
    total += cut.length
    if (total >= maxTotal) break
  }
  return out
}

function changedFilePath(value: any): string | undefined {
  if (typeof value === "string" && value.length > 0) return value
  if (value && typeof value === "object") {
    const file = typeof value.file === "string" && value.file.length > 0 ? value.file : value.path
    if (typeof file === "string" && file.length > 0) return file
  }
  return undefined
}

export interface ChangedFileOptions {
  /** Session location used to make shell paths project-relative. */
  projectRoot?: string
}

function recordedPath(value: string, projectRoot?: string): string {
  if (!projectRoot || !path.isAbsolute(value)) return value
  const relative = path.relative(projectRoot, value)
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return value
  return relative.split(path.sep).join("/")
}

// Shell tool results in OpenCode 2.6.7 contain command/workdir but do not
// reliably contain metadata.files. Only recognize explicit, successful file
// mutations; a read, test, or diagnostic command must not enlarge review scope.
type ShellToken = { value: string; operator: boolean }

function maskHereDocuments(command: string): string {
  const lines = command.split("\n")
  const output: string[] = []
  let delimiter: string | undefined
  let stripTabs = false
  for (const line of lines) {
    if (delimiter !== undefined) {
      output.push("")
      const candidate = stripTabs ? line.replace(/^\t+/, "") : line
      if (candidate.trim() === delimiter) delimiter = undefined
      continue
    }
    const match = line.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/)
    if (!match) {
      output.push(line)
      continue
    }
    output.push(line.slice(0, match.index))
    stripTabs = match[1] === "-"
    delimiter = match[3]
  }
  return output.join("\n")
}

function shellTokens(command: string): ShellToken[] {
  const tokens: ShellToken[] = []
  let value = ""
  let started = false
  let quote: "'" | '"' | undefined
  let escaped = false
  const flush = () => {
    if (started) tokens.push({ value, operator: false })
    value = ""
    started = false
  }
  const operator = (text: string) => {
    flush()
    tokens.push({ value: text, operator: true })
  }
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (escaped) {
      value += char
      started = true
      escaped = false
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = undefined
      else value += char
      started = true
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else if (char === "\\" && i + 1 < command.length) {
        value += command[++i]
      } else value += char
      started = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === "\\") {
      escaped = true
      started = true
      continue
    }
    // Newlines separate commands just like ";" — a multiline script must have
    // every command analyzed, not only the first line.
    if (char === "\n") {
      operator("\n")
      continue
    }
    if (/\s/.test(char)) {
      flush()
      continue
    }
    if (char === ";" || char === "|" || (char === "&" && command[i + 1] !== ">") || char === "(" || char === ")") {
      const next = command[i + 1]
      if ((char === "&" || char === "|") && next === char) {
        operator(char + next)
        i++
      } else operator(char)
      continue
    }
    if ((char === "1" || char === "2") && command[i + 1] === ">" && command[i + 2] === "&" && /[0-9-]/.test(command[i + 3] ?? "")) {
      operator(command.slice(i, i + 4))
      i += 3
      continue
    }
    if ((char === "&" || char === "2") && command[i + 1] === ">") {
      const next = command[i + 2]
      const text = char === "2" ? (next === ">" ? "2>>" : "2>") : next === ">" ? "&>>" : "&>"
      operator(text)
      i += text.length - 1
      continue
    }
    if (char === ">" || char === "<") {
      const next = command[i + 1]
      const third = command[i + 2]
      if (next === "&" && /[0-9-]/.test(third ?? "")) {
        operator(char + next + third)
        i += 2
        continue
      }
      if (next === char || (char === "<" && next === "<" && third === "<")) {
        operator(char + next + (char === "<" && next === "<" && third === "<" ? third : ""))
        i += char === "<" && next === "<" && third === "<" ? 2 : 1
      } else operator(char)
      continue
    }
    value += char
    started = true
  }
  flush()
  return tokens
}

function shellGroups(tokens: readonly ShellToken[]): ShellToken[][] {
  const groups: ShellToken[][] = []
  let group: ShellToken[] = []
  const separators = new Set([";", "&&", "||", "|", "&", "(", ")", "\n"])
  for (const token of tokens) {
    if (token.operator && separators.has(token.value)) {
      if (group.length > 0) groups.push(group)
      group = []
    } else group.push(token)
  }
  if (group.length > 0) groups.push(group)
  return groups
}

function commandIndex(group: readonly ShellToken[]): number {
  let index = 0
  while (index < group.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(group[index].value)) index++
  // Handle the common wrappers without treating their arguments as commands.
  while (index < group.length && ["sudo", "command", "env"].includes(group[index].value)) {
    index++
    while (index < group.length && group[index].value.startsWith("-")) index++
  }
  return index
}

function unresolvedShellPath(value: string): boolean {
  return /[$`*?[\]]/.test(value)
}

function absoluteShellPath(value: string, workdir: string | undefined, projectRoot: string | undefined): string {
  if (path.isAbsolute(value)) return path.normalize(value)
  if (workdir) return path.resolve(workdir, value)
  if (projectRoot) return path.resolve(projectRoot, value)
  return path.normalize(value)
}

function pathIsWithin(root: string, value: string): boolean {
  const relative = path.relative(root, value)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

const TEMP_PATH_ROOTS = [...new Set([tmpdir(), "/tmp", "/var/tmp"].map((root) => path.resolve(root)))]

function isTemporaryShellPath(
  value: string,
  workdir: string | undefined,
  projectRoot: string | undefined,
): boolean {
  if (unresolvedShellPath(value)) return false
  const absolute = absoluteShellPath(value, workdir, projectRoot)
  // A project located under the system temp directory is still review scope.
  if (projectRoot && pathIsWithin(path.resolve(projectRoot), absolute)) return false
  return TEMP_PATH_ROOTS.some((root) => pathIsWithin(root, absolute))
}

function isIgnoredShellPath(value: string, workdir: string | undefined, projectRoot: string | undefined): boolean {
  const clean = value.trim()
  if (["/dev/null", "/dev/stdout", "/dev/stderr"].includes(clean) || /^\/dev\/fd\/[0-9]+$/.test(clean)) return true
  return isTemporaryShellPath(value, workdir, projectRoot)
}

function shellFile(
  value: string,
  workdir: string | undefined,
  projectRoot: string | undefined,
): string | undefined {
  const clean = value.trim()
  if (!clean || clean === "-" || unresolvedShellPath(clean)) return undefined
  const absolute = absoluteShellPath(clean, workdir, projectRoot)
  if (projectRoot) {
    const relative = path.relative(projectRoot, absolute)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined
    }
    return relative.split(path.sep).join("/")
  }
  return (path.isAbsolute(clean) ? clean : path.normalize(clean)).split(path.sep).join("/")
}

function addShellFile(
  files: Set<string>,
  value: string | undefined,
  workdir: string | undefined,
  projectRoot: string | undefined,
): boolean {
  if (!value) return false
  const file = shellFile(value, workdir, projectRoot)
  if (!file) return false
  files.add(file)
  return true
}

const WRITE_CALL_PATTERNS = [
  /(?:Path|path)\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*(?:write_text|write_bytes)\s*\(/g,
  /(?:writeFileSync|writeFile|outputFileSync|outputFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|truncateSync|truncate)\(\s*(['"])([^'"]+)\1/g,
  /(?:File\.(?:write|writeText)|os\.(?:remove|unlink))\(\s*(['"])([^'"]+)\1/g,
  /(?:open|openSync)\(\s*(['"])([^'"]+)\1\s*,\s*(['"])[wa+x]/g,
]
// Language-level writes are recognized even when they occur inside an inline
// interpreter argument. The open() alternative remains mode-sensitive so a
// read-only open() is not mistaken for a mutation.
const WRITE_CALL_PATTERN =
  /\.(?:write_text|write_bytes|unlink|rename|mkdir|rmdir)\s*\(|\b(?:writeFileSync|writeFile|outputFileSync|outputFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|mkdirSync|mkdir|truncateSync|truncate|chmodSync|chmod|chownSync|chown|symlinkSync|symlink|linkSync|link)\s*\(|\b(?:File\.(?:write|writeText|delete|remove|rename|copy)|os\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|system)|shutil\.(?:move|copy|copyfile|rmtree)|subprocess\.(?:run|call|Popen)|child_process\.(?:exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)|execSync|spawnSync|execFileSync|eval|exec|system)\s*\(|\b(?:open|openSync)\s*\([^)]*["'][wa+x]/g

// Package managers whose install/add/remove actions rewrite the project
// manifest (and their lockfile).
const PACKAGE_MANAGER_LOCKFILES: Record<string, string> = {
  npm: "package-lock.json",
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  bun: "bun.lock",
}
const PACKAGE_MANAGER_ACTIONS = ["install", "add", "update", "remove", "uninstall", "ci"]

// git subcommands that rewrite working-tree files; the changed set depends on
// the branch/patch contents, so they are flagged without attribution.
const MUTATING_GIT_SUBCOMMANDS = ["apply", "checkout", "switch", "restore"]

// Interpreters that execute a script file or inline code. Script paths and
// unattributable inline mutations are flagged; literal inline writes are
// inspected separately so known paths can still be attributed.
const INTERPRETER_NAMES = new Set([
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "sh",
  "bash",
  "zsh",
  "fish",
  "perl",
  "ruby",
  "php",
])
// Inline interpreter arguments are code, not script paths. Keep their option
// names here so harmless expressions such as `node -e "console.log(1)"` remain
// quiet, while code containing a mutation is inspected rather than ignored.
const INLINE_INTERPRETER_OPTIONS: Record<string, readonly string[]> = {
  python: ["-c", "--command"],
  python3: ["-c", "--command"],
  node: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  bun: ["-e", "--eval"],
  sh: ["-c"],
  bash: ["-c"],
  zsh: ["-c"],
  fish: ["-c"],
  perl: ["-e", "--eval"],
  ruby: ["-e", "--eval"],
  php: ["-r", "--code"],
}
const SHELL_INTERPRETER_NAMES = new Set(["sh", "bash", "zsh", "fish"])
const INTERPRETER_MODULE_OPTIONS: Record<string, readonly string[]> = {
  python: ["-m", "--module"],
  python3: ["-m", "--module"],
  node: ["-r", "--require", "--import", "--loader", "--experimental-loader"],
  ruby: ["-r", "--require"],
  perl: ["-M"],
}

function interpreterBaseName(name: string): string {
  const base = path.basename(name)
  if (/^python\d+(?:\.\d+)*$/.test(base)) return base.startsWith("python2") ? "python" : "python3"
  if (base === "nodejs") return "node"
  return base
}

function isInterpreterName(name: string): boolean {
  const base = path.basename(name)
  return (
    INTERPRETER_NAMES.has(interpreterBaseName(name)) ||
    /^python\d+(?:\.\d+)*$/.test(base) ||
    base === "nodejs"
  )
}

function hasInterpreterModuleExecution(name: string, args: readonly ShellToken[]): boolean {
  const options = INTERPRETER_MODULE_OPTIONS[interpreterBaseName(name)] ?? []
  return args.some((arg) => {
    if (arg.operator) return false
    return options.some(
      (option) =>
        arg.value === option ||
        (option.startsWith("--") && arg.value.startsWith(`${option}=`)) ||
        (option.length === 2 && arg.value.startsWith(option) && arg.value.length > 2),
    )
  })
}

function inlineInterpreterCode(
  name: string,
  args: readonly ShellToken[],
): { option: boolean; code?: string } {
  const options = INLINE_INTERPRETER_OPTIONS[interpreterBaseName(name)] ?? []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.operator) break
    for (const option of options) {
      if (arg.value === option) {
        const code = args[i + 1]
        return { option: true, code: code && !code.operator ? code.value : undefined }
      }
      if (option.startsWith("--") && arg.value.startsWith(`${option}=`)) {
        return { option: true, code: arg.value.slice(option.length + 1) }
      }
    }
  }
  return { option: false }
}

// Commands invoked by path ("./script", "/opt/tool") run a local program that
// can write anywhere; flagged without attribution.
function isPathFormCommand(name: string): boolean {
  return name.startsWith("./") || name.startsWith("../") || name.startsWith("~/") || name.startsWith("/")
}

function shellAttribution(
  command: string,
  workdir: string | undefined,
  projectRoot: string | undefined,
  languageOnly = false,
): { files: string[]; incomplete: boolean } {
  const files = new Set<string>()
  const masked = maskHereDocuments(command)
  const tokens = shellTokens(masked)
  const inlineCodes: Array<{ code: string; shell: boolean }> = []
  let potential = false
  let incomplete = false

  // Record one mutation at a time. Temporary output is intentionally ignored;
  // every other mutation must either yield a path or produce a warning.
  const mutate = (values: readonly string[], dynamic = false) => {
    potential = true
    let handled = false
    for (const value of values) {
      handled = true
      if (!value) {
        incomplete = true
        continue
      }
      if (isIgnoredShellPath(value, workdir, projectRoot)) continue
      if (addShellFile(files, value, workdir, projectRoot)) continue
      incomplete = true
    }
    if (dynamic || !handled) incomplete = true
  }

  // Redirection is the most common shell-created-file form. Here-document
  // bodies are masked so their contents cannot be mistaken for shell commands.
  const writeOperators = new Set([">", ">>", "2>", "2>>", "&>", "&>>"])
  if (!languageOnly) {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token.operator || !writeOperators.has(token.value)) continue
      const target = tokens[i + 1]
      mutate(target && !target.operator ? [target.value] : [], !target || target.operator)
    }
  }

  if (!languageOnly) {
    for (const group of shellGroups(tokens)) {
      const index = commandIndex(group)
      const name = group[index]?.value
      if (!name) continue
      const args = group.slice(index + 1)
      if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
        const action = args.findIndex((arg) => !arg.operator && PACKAGE_MANAGER_ACTIONS.includes(arg.value))
        if (action >= 0) {
          // With options before the action, the package directory cannot be
          // inferred safely from this command alone.
          if (action === 0) {
            mutate(["package.json", PACKAGE_MANAGER_LOCKFILES[name]])
          } else {
            mutate([], true)
          }
        }
      } else if (name === "tee") {
        const targets: string[] = []
        for (const arg of args) {
          if (arg.operator) break
          if (!arg.value.startsWith("-")) targets.push(arg.value)
        }
        if (targets.length > 0) mutate(targets)
      } else if (name === "sed" && args.some((arg) => arg.value === "-i" || arg.value.startsWith("-i") || arg.value === "--in-place")) {
        const targets: string[] = []
        let expectArgument = false
        let expressionSeen = false
        for (const arg of args) {
          if (arg.operator) break
          if (expectArgument) {
            expectArgument = false
            expressionSeen = true
            continue
          }
          if (["-e", "--expression", "-f", "--file"].includes(arg.value)) {
            expectArgument = true
            expressionSeen = true
            continue
          }
          if (arg.value.startsWith("-")) continue
          if (!expressionSeen) {
            expressionSeen = true
            continue // sed script
          }
          targets.push(arg.value)
        }
        mutate(targets, targets.length === 0)
      } else if (["cp", "mv", "rm", "touch", "ln"].includes(name)) {
        const operands = args.filter((arg) => !arg.operator && !arg.value.startsWith("-")).map((arg) => arg.value)
        const selected = name === "cp" || name === "ln" ? operands.slice(-1) : operands
        mutate(selected, selected.length === 0)
      } else if (name === "git") {
        // Working-tree mutations (apply/checkout/switch/restore): the changed
        // files depend on the patch or branch contents, so warn instead of
        // silently ignoring them.
        const subcommand = args.find((arg) => !arg.operator && !arg.value.startsWith("-"))
        if (subcommand && MUTATING_GIT_SUBCOMMANDS.includes(subcommand.value)) mutate([], true)
      } else if (name === "pip" || name === "pip3") {
        // Environment-level installs mutate the Python environment; no project
        // file can be attributed from the command alone.
        const action = args.findIndex((arg) => !arg.operator && ["install", "uninstall"].includes(arg.value))
        if (action >= 0) mutate([], true)
      }

      // Script execution is checked independently of the name-based rules above
      // (bun is both a package manager and a runtime): an interpreter running a
      // script, module, stdin program, or any command invoked by path can write
      // anywhere. Inline code is inspected separately below.
      if (isPathFormCommand(name)) {
        mutate([], true)
      } else if (isInterpreterName(name)) {
        const normalized = interpreterBaseName(name)
        if (hasInterpreterModuleExecution(normalized, args)) mutate([], true)
        const inline = inlineInterpreterCode(normalized, args)
        if (inline.option) {
          if (inline.code === undefined) mutate([], true)
          else {
            inlineCodes.push({
              code: inline.code,
              shell: SHELL_INTERPRETER_NAMES.has(normalized),
            })
          }
        } else {
          const script = args.find(
            (arg) => !arg.operator && (arg.value === "-" || !arg.value.startsWith("-")),
          )
          const packageManagerCommand =
            normalized === "bun" && script !== undefined && PACKAGE_MANAGER_ACTIONS.includes(script.value)
          if (script && !packageManagerCommand) mutate([], true)
          const stdinScript = args.some(
            (arg) =>
              !arg.operator &&
              (arg.value === "-" || (SHELL_INTERPRETER_NAMES.has(normalized) && arg.value === "-s")),
          )
          if (stdinScript) mutate([], true)
        }
      }
      // These shell forms execute additional code or delete recursively; their
      // changed paths cannot be inferred from the outer command alone.
      if (["eval", "source", "."].includes(name)) mutate([], true)
      if (name === "find" && args.some((arg) => ["-delete", "-exec", "-execdir"].includes(arg.value))) {
        mutate([], true)
      }
    }
  }

  // Analyze inline code with the same attribution rules. Shell interpreters
  // need shell parsing (redirection and nested commands); other interpreters
  // use language-level write recognition only, so comparisons such as `1 > 0`
  // are not misread as shell redirection.
  for (const inline of inlineCodes) {
    const attribution = shellAttribution(inline.code, workdir, projectRoot, !inline.shell)
    for (const file of attribution.files) files.add(file)
    if (attribution.files.length > 0 || attribution.incomplete) potential = true
    if (attribution.incomplete) incomplete = true
  }

  // apply_patch and language-level writes often use here-documents. Inspect
  // the original command for these explicit literal paths, not its shell
  // redirection tokens (whose bodies were masked above).
  if (!languageOnly && /\bapply_patch\b/.test(command)) {
    const targets = [...command.matchAll(/^\s*\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)].map(
      (match) => match[1].trim().replace(/^(['"])(.*)\1$/, "$2"),
    )
    mutate(targets, targets.length === 0)
  }
  const literalWrites: string[] = []
  for (const pattern of WRITE_CALL_PATTERNS) {
    for (const match of command.matchAll(pattern)) literalWrites.push(match[2])
  }
  const writeCalls = [...command.matchAll(WRITE_CALL_PATTERN)].length
  if (writeCalls > 0 || literalWrites.length > 0) {
    mutate(literalWrites, writeCalls > literalWrites.length)
  }

  if (!potential) return { files: [], incomplete: false }
  return { files: [...files], incomplete }
}

// OpenCode records file changes in assistant snapshots, tool results, and
// session diffs. Edit results carry metadata.files; write/edit inputs carry
// the full path. Shell results need the conservative fallback above because
// their metadata commonly has no files array. The return value is the number
// of potential shell mutations whose paths could not be attributed.
export function collectChangedFiles(
  messages: readonly any[],
  into: Set<string>,
  options: ChangedFileOptions = {},
): number {
  let warnings = 0
  for (const m of messages) {
    if (m?.type !== "assistant") continue
    const snapshotFiles = m.snapshot?.files
    if (Array.isArray(snapshotFiles)) {
      for (const file of snapshotFiles) {
        const filePath = changedFilePath(file)
        if (filePath) into.add(recordedPath(filePath, options.projectRoot))
      }
    }

    const content = Array.isArray(m.content) ? m.content : []
    for (const part of content) {
      if (part?.type !== "tool" || part.name === "read" || part.name === "glob" || part.name === "grep") continue
      const state = part.state
      if (!state || (state.status !== undefined && state.status !== "completed")) continue

      if (part.name === "shell" || part.name === "bash") {
        const exit = state.metadata?.exit
        if (exit !== undefined && exit !== 0) continue
        if (typeof state.input?.command !== "string") continue
        const attribution = shellAttribution(state.input.command, state.input.workdir, options.projectRoot)
        for (const file of attribution.files) into.add(file)
        if (attribution.incomplete) warnings++
        continue
      }

      const isFileMutation = part.name === "write" || part.name === "edit" || part.name === "patch"
      const inputPath =
        isFileMutation && typeof state.input?.path === "string" && state.input.path.length > 0
          ? recordedPath(state.input.path, options.projectRoot)
          : undefined
      const metadataFiles = state.metadata?.files
      const metadataPaths: string[] = []
      if (Array.isArray(metadataFiles)) {
        for (const file of metadataFiles) {
          const filePath = changedFilePath(file)
          if (filePath) metadataPaths.push(recordedPath(filePath, options.projectRoot))
        }
      }

      // Prefer OpenCode's structured changed-file records when available. Write
      // results often only have input.path; use that as the fallback. If a result
      // explicitly says it was truncated, retain the input path as well.
      if (metadataPaths.length > 0) {
        for (const filePath of metadataPaths) into.add(filePath)
        if ((state.metadata?.more || state.metadata?.truncated) && inputPath) into.add(inputPath)
      } else if (inputPath) {
        into.add(inputPath)
      }
    }
  }
  return warnings
}

// Kept as an alias for callers of the original helper name.
export const collectSnapshotFiles = collectChangedFiles

// The digest pipeline is pure (it only talks to a structural session API), so
// it lives here and is unit-testable with a mock; index.ts binds it to ctx.session.

export interface DigestSessionApi {
  context: (arg: { sessionID: string }) => Promise<any>
  list: (arg: { parentID?: string; cursor?: string; limit: number }) => Promise<any>
  get?: (arg: { sessionID: string }) => Promise<any>
  /** Complete transcript, including messages removed by context compaction. */
  export?: (arg: { sessionID: string }) => Promise<any>
  /** Optional snapshot-backed diffs; used in addition to message records. */
  diff?: (arg: { sessionID: string; from?: string; to?: string }) => Promise<any>
}

export interface WorkSession {
  sessionID: string
  kind: "origin" | "subagent"
  parentID?: string
  agent?: string
  title?: string
  location?: string
  workspaceID?: string
  subpath?: string
  files: string[]
  /** Potential shell mutations for which no reliable path was available. */
  shellWarnings?: number
}

export interface WorkDigest {
  requests: string[]
  tasks: string[]
  files: string[]
  /** Per-session ownership and locations; omitted for an empty legacy digest. */
  sessions?: WorkSession[]
}

async function listChildSessions(sessionApi: DigestSessionApi, parentID: string): Promise<any[]> {
  const children: any[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  while (true) {
    let page: any
    try {
      // EVERY page carries the same filters (parentID): dropping them on
      // continuation pages would admit unrelated sessions into the digest.
      page =
        cursor === undefined
          ? await sessionApi.list({ parentID, limit: 50 })
          : await sessionApi.list({ parentID, cursor, limit: 50 })
    } catch {
      break // preserve changes collected from earlier pages
    }
    const data = Array.isArray(page) ? page : page?.data ?? []
    if (Array.isArray(data)) children.push(...data)
    const next = page?.cursor?.next
    if (typeof next !== "string" || !next || seenCursors.has(next)) break
    seenCursors.add(next)
    cursor = next
  }
  return children
}

function workSession(
  sessionID: string,
  info: any,
  kind: WorkSession["kind"],
  parentID?: string,
): WorkSession {
  const session: WorkSession = { sessionID, kind, files: [] }
  const infoParent = typeof info?.parentID === "string" ? info.parentID : undefined
  const parent = parentID ?? infoParent
  if (parent) session.parentID = parent
  if (typeof info?.agent === "string" && info.agent) session.agent = info.agent
  if (typeof info?.title === "string" && info.title) session.title = info.title
  const location =
    typeof info?.location === "string"
      ? info.location
      : typeof info?.location?.directory === "string"
        ? info.location.directory
        : typeof info?.directory === "string"
          ? info.directory
          : undefined
  if (location) session.location = location
  const workspaceID =
    typeof info?.location?.workspaceID === "string"
      ? info.location.workspaceID
      : typeof info?.workspaceID === "string"
        ? info.workspaceID
        : undefined
  if (workspaceID) session.workspaceID = workspaceID
  if (typeof info?.subpath === "string" && info.subpath) session.subpath = info.subpath
  return session
}

function addFiles(target: Set<string>, source: Set<string>): void {
  for (const path of source) target.add(path)
}

function sessionProjectRoot(info: any): string | undefined {
  if (typeof info?.location === "string") return info.location
  if (typeof info?.location?.directory === "string") return info.location.directory
  if (typeof info?.directory === "string") return info.directory
  return undefined
}

function exportMessages(result: any): any[] | undefined {
  const data = result?.data ?? result
  if (Array.isArray(data?.messages)) return data.messages
  if (Array.isArray(result?.messages)) return result.messages
  return undefined
}

async function readSessionMessages(sessionApi: DigestSessionApi, sessionID: string): Promise<any[]> {
  if (sessionApi.export) {
    try {
      const messages = exportMessages(await sessionApi.export({ sessionID }))
      if (messages) return messages
    } catch {
      // Older/remote plugin hosts may not expose the experimental export API.
    }
  }
  return (await sessionApi.context({ sessionID })) as any[]
}

async function collectDiffFiles(
  sessionApi: DigestSessionApi,
  sessionID: string,
  messages: readonly any[],
  into: Set<string>,
  projectRoot: string | undefined,
): Promise<void> {
  if (!sessionApi.diff) return
  const userIDs = messages
    .filter((message) => message?.type === "user" && typeof message.id === "string")
    .map((message) => message.id as string)
  // Diff each prompt turn, not just the newest one. OpenCode's default diff is
  // only the latest turn; callers need the complete session attribution.
  const ranges = userIDs.length > 0 ? userIDs.map((from) => ({ from })) : [{}]
  for (const range of ranges) {
    try {
      const result = await sessionApi.diff({ sessionID, ...range })
      const data = Array.isArray(result) ? result : result?.data ?? []
      if (!Array.isArray(data)) continue
      for (const file of data) {
        const filePath = changedFilePath(file)
        if (filePath) into.add(recordedPath(filePath, projectRoot))
      }
    } catch {
      // Non-Git locations and sessions without snapshots legitimately return
      // no diff. Message/tool records and the shell fallback remain available.
    }
  }
}

export async function buildWorkDigest(
  sessionApi: DigestSessionApi,
  callerSessionID: string,
  reviewerAgent: string = "reviewer",
): Promise<WorkDigest> {
  const requests: string[] = []
  const tasks: string[] = []
  const files = new Set<string>()
  const sessions: WorkSession[] = []
  const visited = new Set<string>([callerSessionID])

  // Collect file changes from the caller and every non-review descendant. Only
  // direct-child spawn prompts are retained in the legacy tasks field; they are
  // deliberately not used to construct the reviewer prompt. Each session keeps
  // its own file set so the reviewer can see exactly where the work happened.
  const collectChildren = async (parentID: string, depth: number): Promise<void> => {
    let children: any[]
    try {
      children = await listChildSessions(sessionApi, parentID)
    } catch {
      return // best-effort
    }
    for (const child of children) {
      if (!child?.id || visited.has(child.id)) continue
      visited.add(child.id)
      if (isReviewChild(child, reviewerAgent)) {
        // Do not review a prior reviewer's own history, but still visit any
        // non-review descendants below it.
        await collectChildren(child.id, depth + 1)
        continue
      }
      const session = workSession(child.id, child, "subagent", parentID)
      sessions.push(session)
      const childFiles = new Set<string>()
      try {
        const childMessages = await readSessionMessages(sessionApi, child.id)
        if (depth === 0) {
          const task = collectUserTexts(childMessages)[0]
          if (task) tasks.push(task)
        }
        const projectRoot = sessionProjectRoot(child)
        const warnings = collectChangedFiles(childMessages, childFiles, { projectRoot })
        if (warnings > 0) session.shellWarnings = warnings
        await collectDiffFiles(sessionApi, child.id, childMessages, childFiles, projectRoot)
        session.files = [...childFiles]
        addFiles(files, childFiles)
      } catch {
        // A missing child context must not hide changes from its descendants;
        // retain the session ID/metadata with an empty file attribution.
      }
      await collectChildren(child.id, depth + 1)
    }
  }

  let callerInfo: any
  try {
    callerInfo = await sessionApi.get?.({ sessionID: callerSessionID })
  } catch {
    // Session metadata is useful but optional; context/files remain authoritative.
  }
  const origin = workSession(callerSessionID, callerInfo, "origin")
  sessions.push(origin)
  const originFiles = new Set<string>()
  try {
    const callerMessages = await readSessionMessages(sessionApi, callerSessionID)
    requests.push(...collectUserTexts(callerMessages))
    const projectRoot = sessionProjectRoot(callerInfo)
    const warnings = collectChangedFiles(callerMessages, originFiles, { projectRoot })
    if (warnings > 0) origin.shellWarnings = warnings
    await collectDiffFiles(sessionApi, callerSessionID, callerMessages, originFiles, projectRoot)
    origin.files = [...originFiles]
    addFiles(files, originFiles)
    await collectChildren(callerSessionID, 0)
  } catch {
    // digest unavailable; treated as empty (the review is then not started)
    requests.length = 0
    tasks.length = 0
    files.clear()
    sessions.length = 0
  }
  // Do not cap the file list: the reviewer must receive every recorded change.
  const digest: WorkDigest = { requests, tasks, files: [...files] }
  const hasShellWarnings = sessions.some((session) => (session.shellWarnings ?? 0) > 0)
  if (requests.length > 0 || tasks.length > 0 || files.size > 0 || hasShellWarnings) digest.sessions = sessions
  return digest
}

function formatWorkSession(session: WorkSession): string {
  const label = session.kind === "origin" ? "Originating" : "Subagent"
  const lines = [`- ${label} session ${session.sessionID}`]
  if (session.parentID) lines.push(`  Parent session: ${session.parentID}`)
  if (session.agent) lines.push(`  Agent: ${session.agent}`)
  if (session.title) lines.push(`  Title: ${session.title}`)
  if (session.location) lines.push(`  Location: ${session.location}`)
  if (session.workspaceID) lines.push(`  Workspace ID: ${session.workspaceID}`)
  if (session.subpath) lines.push(`  Subpath: ${session.subpath}`)
  if (session.files.length === 0) {
    lines.push("  Files added/edited: none recorded in the available history")
  } else {
    lines.push("  Files added/edited:")
    for (const file of session.files) lines.push(`    - ${file}`)
  }
  if ((session.shellWarnings ?? 0) > 0) {
    lines.push(
      `  Warning: ${session.shellWarnings} potential shell mutation(s) have no reliable file path; ` +
        "inspect the session transcript for those changes.",
    )
  }
  return lines.join("\n")
}

// Build the reviewer prompt separately from the digest so follow-up requests
// and subagent spawn prompts cannot accidentally become part of the task.
export function buildReviewTask(
  sessionID: string,
  digest: {
    files: readonly string[]
    requests?: readonly string[]
    tasks?: readonly string[]
    sessions?: readonly WorkSession[]
  },
  focus?: string,
): string {
  const hasShellWarnings = (digest.sessions ?? []).some((session) => (session.shellWarnings ?? 0) > 0)
  const sections = [
    `Review the work in originating session ${sessionID} — the session that spawned this reviewer. ` +
      "Review that session's changes and all files added or edited in its work, including changes made by its subagent sessions. " +
      "This is not a blind directory scan.",
  ]

  if (digest.sessions && digest.sessions.length > 0) {
    sections.push(
      "Complete session/work attribution (request history and subagent spawn messages are intentionally omitted):\n" +
        digest.sessions.map(formatWorkSession).join("\n"),
    )
  }

  if (digest.files.length > 0) {
    sections.push(
      `${hasShellWarnings ? "Reliably attributed" : "Complete set of"} files added/edited (including subagent changes):\n` +
        digest.files.map((file) => `- ${file}`).join("\n"),
    )
  } else if (hasShellWarnings) {
    sections.push(
      "No reliable file paths were recorded for some potential shell mutations. Inspect the originating session's work " +
        "and the per-session warnings; do not assume the available history is a complete file list.",
    )
  } else {
    sections.push(
      "No file changes were recorded in the available session history. Review the originating session's work " +
        "in the current project state, using only files relevant to that work.",
    )
  }

  if (focus && focus.trim()) sections.push(`Review focus: ${focus.trim()}`)
  sections.push(FALLBACK_RUBRIC)
  sections.push(
    "Keep the review scoped to the originating session and its file changes; use the per-session work attribution above " +
      "to find each location; do not use unrelated follow-up history or subagent spawn messages. " +
      (digest.files.length > 0 && !hasShellWarnings
        ? "Read every file in the complete list above and inspect surrounding code only as needed for context. "
        : digest.files.length > 0
          ? "Read every reliably attributed file above, then inspect the flagged shell work and surrounding code as needed. "
          : "Inspect the files relevant to the originating session and use glob/grep only as needed for context. ") +
      "Complete the entire review yourself in this session — subagent spawning is unavailable.",
  )
  return sections.join("\n\n")
}

// --- Concurrency guard ------------------------------------------------------
// Servers that swap the loaded model per request (e.g. llama.cpp-style
// single-GPU servers) thrash under concurrent cross-model requests; reviews
// wait until no OTHER session has a request in flight. These predicates are the
// pure decision core of that guard (the registry/event loop lives in index.ts,
// which needs ctx.event).

// OpenCode's own busy predicate: time.busy set and newer than time.idle.
export function isBusyInfo(info: Record<string, any> | undefined): boolean {
  const t = info?.time
  return t?.busy !== undefined && (t.idle === undefined || t.busy > t.idle)
}

// Review children are identified by the reviewer agent ONLY — a "Review:"
// title alone must not classify a session (a normal work agent may
// legitimately use that title, and its work must stay in the digest). The
// agent name is configurable so hosts that rename the agent stay consistent.
export function isReviewChild(child: Record<string, any> | undefined, reviewerAgent: string = "reviewer"): boolean {
  return child?.agent === reviewerAgent
}

// Apply one session event to the busy-session registry. Mirrors the event-loop
// logic in index.ts: started/status-busy add; idle and terminal events remove;
// a session.status with any other status type is a no-op.
export function applyBusyEvent(
  busy: Set<string>,
  evType: string,
  sessionID: string | undefined,
  statusType?: string,
): void {
  if (typeof sessionID !== "string") return
  if (evType === "session.execution.started") busy.add(sessionID)
  else if (evType === "session.status") {
    if (statusType === "busy") busy.add(sessionID)
    else if (statusType === "idle") busy.delete(sessionID)
  } else busy.delete(sessionID) // idle / succeeded / failed / interrupted
}

// The exact params for creating a reviewer child session. Both the first
// attempt and the transient-failure retry use this SAME payload: the explicit
// model + reviewer agent + read-only permissions. Never inherit the caller's
// model/agent — on a single-model server that would silently review with the
// wrong model. Fail closed instead.
export function reviewSessionParams(
  wireId: string,
  catalogId: string,
  providerID: string,
  parentID: string,
) {
  return {
    title: `Review: ${wireId}`,
    parentID,
    agent: "reviewer",
    model: { providerID, id: catalogId },
    permissions: READ_ONLY_PERMISSIONS,
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
