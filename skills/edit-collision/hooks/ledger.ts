export type LedgerFile = { path: string; at: number }

export type Ledger = {
  id: string
  title: string
  cwd: string
  updatedAt: number
  ended: boolean
  files: Record<string, LedgerFile>
}

export type Command =
  | { kind: 'status' }
  | { kind: 'on' }
  | { kind: 'off' }
  | { kind: 'window'; minutes: number }
  | { kind: 'usage' }

export type Counts = { asked: number; proceeded: number; worktree: number; cancelled: number }

export type StatusInput = {
  isOn: boolean
  windowMin: number
  now: number
  others: Ledger[]
  mine: Ledger | undefined
  counts: Counts
}

export const DEFAULT_WINDOW_MIN = 30
// How long after its last heartbeat another session still counts as open: three
// missed 60 s heartbeats mean it is gone, for example its process was killed.
export const LIVE_MS = 3 * 60_000

const MINUTE = 60_000
const TITLE_MAX = 80
// Memory and mod data that many sessions write on purpose.
const IGNORED = ['/.claude/projects/', '/.claude/mods-data/']

// One spelling per file: slashes, no dot segments, relative paths resolved
// against the session folder, and a drive path lowercased as a whole because
// Windows ignores case there.
export const normalizePath = (path: string, cwd: string): string => {
  let full = path.trim().replace(/\\/g, '/')

  if (!/^([a-z]:)?\//i.test(full)) {
    full = `${cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')}/${full}`
  }

  const drive = /^[a-z]:/i.test(full) ? full.slice(0, 2) : ''
  const parts: string[] = []

  for (const part of full.slice(drive.length).split('/')) {
    if (part === '..') {
      parts.pop()
    } else if (part !== '' && part !== '.') {
      parts.push(part)
    }
  }

  const key = `${drive}/${parts.join('/')}`

  return drive === '' ? key : key.toLowerCase()
}

export const isIgnored = (key: string): boolean => IGNORED.some(part => key.includes(part))

export const parseLedger = (text: string): Ledger | undefined => {
  try {
    const raw: unknown = JSON.parse(text)

    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return undefined
    }

    const { id, title, cwd, updatedAt, ended, files } = raw as Record<string, unknown>

    if (
      typeof id !== 'string' ||
      typeof updatedAt !== 'number' ||
      typeof ended !== 'boolean' ||
      typeof files !== 'object' ||
      files === null ||
      Array.isArray(files)
    ) {
      return undefined
    }

    const kept: Record<string, LedgerFile> = {}

    for (const [key, entry] of Object.entries(files)) {
      const { path, at } = (entry ?? {}) as Record<string, unknown>

      if (typeof path === 'string' && typeof at === 'number') {
        kept[key] = { path, at }
      }
    }

    return {
      id,
      title: typeof title === 'string' ? title : '',
      cwd: typeof cwd === 'string' ? cwd : '',
      updatedAt,
      ended,
      files: kept,
    }
  } catch {
    return undefined
  }
}

export const isLive = (ledger: Ledger, now: number): boolean => !ledger.ended && now - ledger.updatedAt <= LIVE_MS

export const recentFiles = (ledger: Ledger, now: number, windowMs: number): LedgerFile[] =>
  Object.values(ledger.files)
    .filter(file => now - file.at <= windowMs)
    .sort((a, b) => b.at - a.at)

export const pruneFiles = (
  files: Record<string, LedgerFile>,
  now: number,
  windowMs: number,
): Record<string, LedgerFile> =>
  Object.fromEntries(Object.entries(files).filter(([, file]) => now - file.at <= 2 * windowMs))

export const proceededKey = (otherId: string, key: string): string => `${otherId}|${key}`

// The newest edit of the file by a live session, unless the person already
// allowed that edit (an edit made after the allowance is a new question).
export const findCollision = (
  others: Ledger[],
  key: string,
  now: number,
  windowMs: number,
  proceeded: Map<string, number>,
): { other: Ledger; at: number } | undefined => {
  let found: { other: Ledger; at: number } | undefined

  for (const other of others) {
    const file = other.files[key]

    if (
      file !== undefined &&
      isLive(other, now) &&
      now - file.at <= windowMs &&
      file.at > (proceeded.get(proceededKey(other.id, key)) ?? -Infinity) &&
      file.at > (found?.at ?? -Infinity)
    ) {
      found = { other, at: file.at }
    }
  }

  return found
}

export const ago = (ms: number): string => {
  const minutes = Math.floor(ms / MINUTE)

  return minutes < 1 ? 'just now' : `${minutes} min ago`
}

export const titleOf = (custom: string | undefined, first: string | undefined): string =>
  (custom?.trim() || first || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX)

export const labelOf = (ledger: Pick<Ledger, 'id' | 'title'>): string =>
  ledger.title === '' ? `session ${ledger.id.slice(0, 8)}` : ledger.title

export const askText = (title: string, file: string, when: string): string =>
  `Another open session, "${title}", edited ${file} ${when}. Edit it here too?`

const refusal = (title: string, path: string, when: string) =>
  `Not edited: another open session ("${title}") edited ${path} ${when}`

export const worktreeDeny = (title: string, path: string, when: string): string =>
  `${refusal(title, path, when)}. The person wants this session's work moved into a git worktree so the two sessions stop changing the same files. First list the files you already changed in this checkout (they stay here), then use the EnterWorktree tool and make this change inside the worktree.`

export const cancelDeny = (title: string, path: string, when: string): string =>
  `${refusal(title, path, when)}, and the person cancelled this edit. Do not change this file again; tell the person what you were about to change and ask how to go on.`

export const typedDeny = (title: string, path: string, when: string, typed: string): string =>
  `${refusal(title, path, when)}. The person answered: "${typed}". Follow that before touching this file again.`

export const parseCommand = (args: string): Command => {
  const window = /^window\s+(\d+)$/.exec(args)

  if (args === '') {
    return { kind: 'status' }
  }

  if (args === 'on' || args === 'off') {
    return { kind: args }
  }

  return window !== null && Number(window[1]) > 0 ? { kind: 'window', minutes: Number(window[1]) } : { kind: 'usage' }
}

export const statusText = ({ isOn, windowMin, now, others, mine, counts }: StatusInput): string => {
  const windowMs = windowMin * MINUTE
  const lines = others
    .filter(other => isLive(other, now))
    .map(other => ({ other, files: recentFiles(other, now, windowMs) }))
    .filter(({ files }) => files.length > 0)
    .map(({ other, files }) => {
      const count = `${files.length} file${files.length === 1 ? '' : 's'}`

      return `  ${labelOf(other)}: ${count}, last edit ${ago(now - (files[0]?.at ?? now))}`
    })
  const own = mine === undefined ? [] : recentFiles(mine, now, windowMs).map(file => `  ${file.path} ${ago(now - file.at)}`)

  return [
    `edit-collision: ${isOn ? 'on' : 'off'}, window ${windowMin} min`,
    'Other open sessions with recent edits:',
    ...(lines.length > 0 ? lines : ['  none']),
    'This session recent files:',
    ...(own.length > 0 ? own : ['  none']),
    `This session: asked ${counts.asked}, proceeded ${counts.proceeded}, worktree ${counts.worktree}, cancelled ${counts.cancelled}`,
  ].join('\n')
}
