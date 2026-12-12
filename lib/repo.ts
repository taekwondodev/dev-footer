import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, open, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface Diff {
  readonly added: number
  readonly removed: number
}

export interface RepoFacts {
  readonly url?: string
  readonly defaultBranch?: string
  readonly worktrees: number
  readonly diff?: Diff
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'

export interface PullRequest {
  readonly number: number
  readonly url: string
  readonly state: PullRequestState
}

const NO_REPO: RepoFacts = { worktrees: 0 }
// Untracked files are counted by reading them; these bounds keep a stray
// unignored build directory from turning a refresh into a full scan.
const UNTRACKED_FILES = 500
const UNTRACKED_BYTES = 1024 * 1024
const UNTRACKED_CONCURRENCY = 16
// Git's binary heuristic: a NUL byte within the first 8000 bytes.
const BINARY_PROBE = 8000
const TIMEOUT_MS = 10_000

// Direct macOS ARM64 binaries for this machine: skip fish PATH scans and /usr/bin/xcrun shims.
const XCODE_GIT = '/Applications/Xcode.app/Contents/Developer/usr/bin/git'
const CLT_GIT = '/Library/Developer/CommandLineTools/usr/bin/git'
export const GIT_BINARY = existsSync(XCODE_GIT) ? XCODE_GIT : existsSync(CLT_GIT) ? CLT_GIT : '/usr/bin/git'
export const GH_BINARY = '/opt/homebrew/bin/gh'
const GITHUB_USER = 'taekwondodev'
const GH_ENV: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }

interface Checkout {
  readonly root: string
  readonly common: string
}

interface RepoSlug {
  readonly owner: string
  readonly name: string
}

interface RepoMeta extends Checkout {
  readonly url?: string
  readonly slug?: RepoSlug
  readonly fork: boolean
  readonly defaultBranch?: string
}

const META_CACHE_LIMIT = 32
const metaCache = new Map<string, RepoMeta | null>()
let metaEpoch = 0

export function invalidateRepoMeta(cwd?: string): void {
  metaEpoch += 1
  if (cwd === undefined) metaCache.clear()
  else metaCache.delete(resolve(cwd))
}

function cacheMeta(key: string, value: RepoMeta | null): void {
  metaCache.delete(key)
  metaCache.set(key, value)
  while (metaCache.size > META_CACHE_LIMIT) metaCache.delete(metaCache.keys().next().value!)
}

async function checkout(cwd: string): Promise<Checkout | undefined> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    const info = await stat(dotGit).catch(() => undefined)
    if (info?.isDirectory()) return { root: dir, common: dotGit }
    if (info?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'))?.[1]?.trim()
      if (pointer === undefined) return undefined
      const gitDir = resolve(dir, pointer)
      const common = await readFile(join(gitDir, 'commondir'), 'utf8').then(
        common => resolve(gitDir, common.trim()),
        () => gitDir,
      )
      return { root: dir, common }
    }
    if (dirname(dir) === dir) return undefined
  }
}

function githubSlug(config: string): RepoSlug | undefined {
  const origin = /\[remote "origin"\]([^[]*)/.exec(config)?.[1]
  const url = origin === undefined ? undefined : /^\s*url\s*=\s*(\S+)/m.exec(origin)?.[1]
  const match =
    url === undefined
      ? undefined
      : /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url)
  return match === null || match === undefined ? undefined : { owner: match[1]!, name: match[2]! }
}

export function githubUrl(config: string): string | undefined {
  const slug = githubSlug(config)
  return slug === undefined ? undefined : `https://github.com/${slug.owner}/${slug.name}`
}

// A linked worktree counts while the checkout its admin entry points to still exists.
async function linkedWorktrees(common: string): Promise<number> {
  const admin = join(common, 'worktrees')
  const names = await readdir(admin).catch(() => [])
  if (names.length === 0) return 0
  const alive = await Promise.all(
    names.map(name =>
      readFile(join(admin, name, 'gitdir'), 'utf8').then(
        path => access(path.trim()).then(() => true, () => false),
        () => false,
      ),
    ),
  )
  let count = 0
  for (const ok of alive) if (ok) count++
  return count
}

async function defaultBranch(common: string): Promise<string | undefined> {
  const head = await readFile(join(common, 'refs/remotes/origin/HEAD'), 'utf8').catch(() => '')
  return /^ref: refs\/remotes\/origin\/(.+)$/m.exec(head)?.[1]?.trim()
}

// --no-optional-locks keeps git from refreshing the index, so the footer writes nothing.
async function git(root: string, ...args: string[]): Promise<string> {
  const options = { cwd: root, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }
  return (await run(GIT_BINARY, ['--no-optional-locks', ...args], options)).stdout
}

export function shortstat(text: string): Diff {
  return {
    added: Number(/(\d+) insertions?\(\+\)/.exec(text)?.[1] ?? 0),
    removed: Number(/(\d+) deletions?\(-\)/.exec(text)?.[1] ?? 0),
  }
}

// Counts lines like git does for an added file; binary and oversized files count as zero.
async function fileLines(path: string): Promise<number> {
  const file = await open(path, 'r').catch(() => undefined)
  if (file === undefined) return 0
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size === 0 || info.size > UNTRACKED_BYTES) return 0
    const content = await file.readFile()
    if (content.subarray(0, BINARY_PROBE).includes(0)) return 0
    let lines = 0
    for (let index = content.indexOf(10); index !== -1; index = content.indexOf(10, index + 1)) lines++
    return content[content.length - 1] === 10 ? lines : lines + 1
  } finally {
    await file.close()
  }
}

async function countUntrackedLines(root: string, untracked: string): Promise<number> {
  if (untracked.length === 0) return 0
  const names: string[] = []
  let start = 0
  while (start < untracked.length && names.length < UNTRACKED_FILES) {
    const end = untracked.indexOf('\0', start)
    const sliceEnd = end === -1 ? untracked.length : end
    if (sliceEnd > start) names.push(untracked.slice(start, sliceEnd))
    if (end === -1) break
    start = end + 1
  }
  if (names.length === 0) return 0
  let total = 0
  if (names.length <= UNTRACKED_CONCURRENCY) {
    const counts = await Promise.all(names.map(name => fileLines(join(root, name))))
    for (const lines of counts) total += lines
    return total
  }
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const name = names[cursor++]!
      const lines = await fileLines(join(root, name))
      total += lines
    }
  }
  await Promise.all(Array.from({ length: UNTRACKED_CONCURRENCY }, worker))
  return total
}

// Tracked changes against HEAD, staged or not, plus the lines of untracked files.
// --no-renames --no-ext-diff --no-textconv skip work that shortstat line counts never use.
async function readDiff(root: string): Promise<Diff | undefined> {
  try {
    const [tracked, untracked] = await Promise.all([
      git(root, 'diff', 'HEAD', '--shortstat', '--no-renames', '--no-ext-diff', '--no-textconv'),
      git(root, 'ls-files', '--others', '--exclude-standard', '-z'),
    ])
    const diff = shortstat(tracked)
    if (untracked.length === 0) return diff
    const extra = await countUntrackedLines(root, untracked)
    return extra === 0 ? diff : { added: diff.added + extra, removed: diff.removed }
  } catch {
    return undefined
  }
}

function isForkConfig(config: string): boolean {
  return /\[remote "upstream"\]/.test(config) || /^\s*gh-resolved\s*=\s*(?!base\b)\S+/m.test(config)
}

async function readRepoMeta(cwd: string): Promise<RepoMeta | null> {
  const key = resolve(cwd)
  if (metaCache.has(key)) return metaCache.get(key)!
  const epoch = metaEpoch
  const found = await checkout(cwd).catch(() => undefined)
  if (found === undefined) {
    if (epoch === metaEpoch) cacheMeta(key, null)
    return null
  }
  const [config, branch] = await Promise.all([
    readFile(join(found.common, 'config'), 'utf8').catch(() => ''),
    defaultBranch(found.common),
  ])
  const slug = githubSlug(config)
  const url = slug === undefined ? undefined : `https://github.com/${slug.owner}/${slug.name}`
  const meta: RepoMeta = {
    root: found.root,
    common: found.common,
    fork: isForkConfig(config),
    ...(url === undefined ? {} : { url }),
    ...(slug === undefined ? {} : { slug }),
    ...(branch === undefined ? {} : { defaultBranch: branch }),
  }
  if (epoch === metaEpoch) cacheMeta(key, meta)
  return meta
}

export async function readRepoFacts(cwd: string): Promise<RepoFacts> {
  const meta = await readRepoMeta(cwd)
  if (meta === null) return NO_REPO
  const [worktrees, diff] = await Promise.all([linkedWorktrees(meta.common), readDiff(meta.root)])
  return {
    ...(meta.url === undefined ? {} : { url: meta.url }),
    ...(meta.defaultBranch === undefined ? {} : { defaultBranch: meta.defaultBranch }),
    worktrees,
    ...(diff === undefined ? {} : { diff }),
  }
}

export function pullRequestState(state: string, isDraft: boolean): PullRequestState {
  if (state === 'MERGED') return 'merged'
  if (state === 'CLOSED') return 'closed'
  return isDraft ? 'draft' : 'open'
}

export function restPullRequest(item: unknown): PullRequest | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const record = item as Record<string, unknown>
  if (typeof record.number !== 'number' || typeof record.html_url !== 'string') return undefined
  const state: PullRequestState =
    record.merged_at !== null && record.merged_at !== undefined
      ? 'merged'
      : record.state === 'closed'
        ? 'closed'
        : record.draft === true
          ? 'draft'
          : 'open'
  return { number: record.number, url: record.html_url, state }
}

const PR_ETAG_LIMIT = 32
const prEtagCache = new Map<string, { readonly etag: string; readonly value?: PullRequest }>()
let ghTokenPromise: Promise<string | undefined> | undefined

function cacheEtag(key: string, entry: { readonly etag: string; readonly value?: PullRequest }): void {
  prEtagCache.delete(key)
  prEtagCache.set(key, entry)
  while (prEtagCache.size > PR_ETAG_LIMIT) prEtagCache.delete(prEtagCache.keys().next().value!)
}

function ghToken(): Promise<string | undefined> {
  if (ghTokenPromise === undefined) {
    const pending = run(GH_BINARY, ['auth', 'token'], { timeout: TIMEOUT_MS, env: GH_ENV }).then(
      ({ stdout }) => {
        const token = stdout.trim()
        if (token === '') {
          if (ghTokenPromise === pending) ghTokenPromise = undefined
          return undefined
        }
        return token
      },
      () => {
        if (ghTokenPromise === pending) ghTokenPromise = undefined
        return undefined
      },
    )
    ghTokenPromise = pending
  }
  return ghTokenPromise
}

export interface PullRequestDeps {
  readonly getToken?: () => Promise<string | undefined>
  readonly invalidateToken?: () => void
  readonly ghFallback?: (cwd: string, branch: string) => Promise<PullRequest | undefined>
}

async function fetchRestPullRequest(slug: RepoSlug, branch: string, token: string): Promise<{ readonly status: number; readonly value?: PullRequest }> {
  const key = `${slug.owner}/${slug.name}\0${branch}`
  const cached = prEtagCache.get(key)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dev-footer',
    ...(cached === undefined ? {} : { 'If-None-Match': cached.etag }),
  }
  const url = `https://api.github.com/repos/${slug.owner}/${slug.name}/pulls?head=${encodeURIComponent(`${slug.owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=1`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status === 304 && cached !== undefined) return { status: 304, value: cached.value }
  if (!res.ok) return { status: res.status }
  const items: unknown = await res.json()
  const value = Array.isArray(items) ? restPullRequest(items[0]) : undefined
  const etag = res.headers.get('etag')
  if (etag !== null && etag !== '') cacheEtag(key, { etag, ...(value === undefined ? {} : { value }) })
  return { status: res.status, value }
}

async function readPullRequestViaGh(cwd: string, branch: string): Promise<PullRequest | undefined> {
  const { stdout } = await run(GH_BINARY, ['pr', 'view', branch, '--json', 'number,url,state,isDraft'], {
    cwd,
    timeout: TIMEOUT_MS,
    env: GH_ENV,
  })
  const view = JSON.parse(stdout) as { number: number; url: string; state: string; isDraft: boolean }
  return { number: view.number, url: view.url, state: pullRequestState(view.state, view.isDraft) }
}

// The latest pull request whose head is `branch`: direct GitHub REST + ETag for own non-fork
// repos using a once-resolved gh token, with direct /opt/homebrew/bin/gh fallback for forks.
export async function readPullRequest(
  cwd: string,
  branch: string,
  deps?: PullRequestDeps,
): Promise<PullRequest | undefined> {
  const getToken = deps?.getToken ?? ghToken
  const invalidateToken =
    deps?.invalidateToken ??
    (() => {
      ghTokenPromise = undefined
    })
  const ghFallback = deps?.ghFallback ?? readPullRequestViaGh
  try {
    const meta = await readRepoMeta(cwd)
    if (meta?.slug?.owner === GITHUB_USER && !meta.fork) {
      let token = await getToken()
      if (token !== undefined) {
        let result = await fetchRestPullRequest(meta.slug, branch, token)
        if (result.status === 401) {
          invalidateToken()
          token = await getToken()
          if (token !== undefined) result = await fetchRestPullRequest(meta.slug, branch, token)
        }
        if (result.status === 200 || result.status === 304) return result.value
      }
    }
    return await ghFallback(cwd, branch)
  } catch {
    return undefined
  }
}
