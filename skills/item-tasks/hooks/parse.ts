import type { ItemTasksItem, ItemTasksRow, ItemTasksState } from '../types'

const BAR = 11

const KNOWN: ItemTasksState[] = ['done', 'pending', 'in progress', 'question', 'blocked', 'dropped']

// Fixed display order of the pane.
const GROUPS: [ItemTasksState, string][] = [
  ['in progress', 'In progress'],
  ['question', 'Question'],
  ['blocked', 'Blocked'],
  ['pending', 'Pending'],
  ['other', 'Other'],
  ['done', 'Done'],
  ['dropped', 'Dropped'],
]

// A state cell is a state word with an optional note: `blocked (live run paused)`.
const stateOf = (cell: string): Pick<ItemTasksRow, 'state' | 'note'> => {
  const open = cell.indexOf('(')
  const head = (open < 0 ? cell : cell.slice(0, open)).trim().toLowerCase()
  const state = KNOWN.find(s => s === head)

  if (state === undefined) {
    return { state: 'other', note: cell }
  }

  return { state, note: open < 0 ? '' : cell.slice(open + 1).replace(/\)\s*$/, '').trim() }
}

export const parseTable = (text: string): ItemTasksRow[] => {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => line.startsWith('| Task | State |'))
  const rows: ItemTasksRow[] = []

  if (start < 0) {
    return rows
  }

  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('|')) {
      break
    }

    if (/^\|[\s:|-]*$/.test(line)) {
      continue
    }

    // One pipe closes each cell; a backslash keeps a pipe inside its cell.
    const [task = '', state = ''] = line
      .trim()
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map(cell => cell.trim())

    rows.push({ task, ...stateOf(state) })
  }

  return rows
}

const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim())

const plain = (cell: string) => cell.replace(/[`*]/g, '').trim()

// True for every line inside a fenced block, fence lines included. CommonMark fences: 3 or more backticks or tildes, up to 3
// leading spaces; a backtick fence has no backtick in its info string; it closes only on the same character, at least as
// long, with nothing after it; an unclosed fence runs to the end.
const fenceMask = (lines: string[]): boolean[] => {
  let open: { ch: string; len: number } | null = null

  return lines.map(line => {
    const found = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const mark = found?.[1] ?? ''

    if (open) {
      if (mark[0] === open.ch && mark.length >= open.len && !found?.[2]?.trim()) {
        open = null
      }

      return true
    }

    if (!found || (mark[0] === '`' && found[2]?.includes('`'))) {
      return false
    }

    open = { ch: mark[0] ?? '', len: mark.length }

    return true
  })
}

// Lowercase column names when the two lines are a header row plus a delimiter row of the same width, else null.
const headNames = (head: string, delim: string): string[] | null => {
  const names = cellsOf(head)
  const rule = cellsOf(delim)

  if (!head.includes('|') || names.length < 2 || rule.length !== names.length || !rule.every(c => /^:?-{3,}:?$/.test(c))) {
    return null
  }

  return names.map(c => plain(c).toLowerCase())
}

// Task rows that the main table does not hold (above it, after a blank line inside it, in a second
// task table). parseTable never reads them, so they are flagged here instead of guessed into the count.
export const strayRows = (text: string): { count: number; first: number } => {
  const lines = text.split(/\r?\n/)
  const main = lines.findIndex(line => line.startsWith('| Task | State |'))
  let end = main

  while (main >= 0 && end < lines.length && lines[end]?.startsWith('|')) {
    end++
  }

  // A block is a run of table lines outside fenced code; the main table is not part of any.
  const blocks: number[][] = [[]]
  const fenced = fenceMask(lines)

  lines.forEach((line, at) => {
    if (fenced[at] || !line.trim().startsWith('|') || (at >= main && at < end)) {
      if (blocks.at(-1)?.length) {
        blocks.push([])
      }
    } else {
      blocks.at(-1)?.push(at)
    }
  })

  const strays = blocks.flatMap(block => {
    const [head = 0, rule = 0] = block
    const names = block.length >= 2 ? headNames(lines[head] ?? '', lines[rule] ?? '') : null

    if (names) {
      return names.includes('task') && names.includes('state') ? block.slice(2) : []
    }

    // No header: the State cell is the second one, as in the main table.
    return block.filter(at => stateOf(plain(cellsOf(lines[at] ?? '')[1] ?? '')).state !== 'other')
  })

  return { count: strays.length, first: (strays[0] ?? -1) + 1 }
}

export const summarize = (rows: ItemTasksRow[]) => {
  const counts = Object.fromEntries(
    [...KNOWN, 'other'].map(state => [state, rows.filter(row => row.state === state).length]),
  ) as Record<ItemTasksState, number>
  const base = rows.length - counts.dropped
  const percent = base === 0 ? 0 : Math.round((100 * counts.done) / base)

  return { total: rows.length, base, done: counts.done, percent, counts }
}

export const parseItems = (names: string[]): ItemTasksItem[] => {
  const items: ItemTasksItem[] = []

  for (const folder of names) {
    const found = /^(\d{3}) - (.+)$/.exec(folder)

    if (found?.[1] && found[2]) {
      items.push({ id: found[1], name: found[2], folder })
    }
  }

  return items.sort((a, b) => a.id.localeCompare(b.id))
}

export const idFromTitle = (title: string): string | undefined =>
  /^(\d{3})(?: - | )/.exec(title.trim())?.[1]

// Harness blocks quote other items (child reports, peer messages). Same list as hooks/item-context/item-context.mjs.
// Each block becomes one NUL so the text around it never joins into an id or a name; an unclosed opening tag
// drops the rest of the prompt (fail closed).
const BLOCK_TAGS = [
  'system-reminder',
  'side-sessions-event',
  'cross-session-message',
  'task-notification',
  'teammate-message',
  'ci-monitor-event',
  'local-command-stdout',
]
const stripBlocks = (text: string): string => {
  const open = new RegExp(`<(${BLOCK_TAGS.join('|')})(?=[\\s>])`, 'g')
  let out = ''
  let last = 0

  for (let m = open.exec(text); m; m = open.exec(text)) {
    out += text.slice(last, m.index)
    const end = text.indexOf(`</${m[1]}>`, m.index)

    if (end < 0) return out + '\0'

    out += '\0'
    last = open.lastIndex = end + (m[1]?.length ?? 0) + 3
  }

  return out + text.slice(last)
}

// With several items named in one prompt, the one named first wins.
export const idFromPrompt = (prompt: string, items: ItemTasksItem[]): string | undefined => {
  const text = stripBlocks(prompt)
  const lower = text.toLowerCase()
  let best: { id: string; at: number } | undefined

  for (const item of items) {
    const at = [text.search(new RegExp(`(?<!\\d)${item.id}(?!\\d)`)), lower.indexOf(item.name.toLowerCase())]
      .filter(index => index >= 0)
      .sort((a, b) => a - b)[0]

    if (at !== undefined && (best === undefined || at < best.at)) {
      best = { id: item.id, at }
    }
  }

  return best?.id
}

// An id with no folder cannot resolve, so it falls through to the next source.
export const pickItem = (
  items: ItemTasksItem[],
  by: { pin?: string; title?: string; named?: string | null },
): ItemTasksItem | undefined => {
  const find = (id?: string | null) => items.find(item => item.id === id)

  return find(by.pin) ?? find(idFromTitle(by.title ?? '')) ?? find(by.named)
}

const bar = (percent: number) => {
  const filled = Math.round((percent * BAR) / 100)

  return '█'.repeat(filled) + '░'.repeat(BAR - filled)
}

type Part = { text: string; isWarning: boolean }

// The counts that follow the head of a summary, zero ones left out.
const countParts = (counts: Record<ItemTasksState, number>): Part[] => {
  const shown: [ItemTasksState, boolean][] = [
    ['in progress', false],
    ['question', true],
    ['blocked', true],
  ]

  return shown
    .filter(([state]) => counts[state] > 0)
    .map(([state, isWarning]) => ({ text: `${counts[state]} ${state}`, isWarning }))
}

// No table to read (no item, or no STATUS.md): the meter still shows, empty.
const emptyParts = (label: string): Part[] => [
  { text: `${label === '' ? '' : `${label} · `}0/0`, isWarning: false },
]

export const summaryParts = (rows: ItemTasksRow[] | null, label = '', strays = 0): Part[] => {
  if (rows === null) {
    return emptyParts(label)
  }

  const { base, done, percent, counts } = summarize(rows)
  const head = `${label === '' ? '' : `${label} · `}${done}/${base} done · ${percent}% ${bar(percent)}`

  const stray = { text: `${strays} row${strays === 1 ? '' : 's'} outside the table`, isWarning: true }

  return [{ text: head, isWarning: false }, ...countParts(counts), ...(strays > 0 ? [stray] : [])]
}

export const groupRows = (rows: ItemTasksRow[]): { title: string; rows: ItemTasksRow[] }[] =>
  GROUPS.map(([state, title]) => ({ title, rows: rows.filter(row => row.state === state) })).filter(
    group => group.rows.length > 0,
  )

// The last count of each kind wins: a runner prints its totals after the per-suite lines.
const lastCount = (text: string, patterns: RegExp[]) => {
  let best: { at: number; count: number } | undefined

  for (const pattern of patterns) {
    for (const found of text.matchAll(pattern)) {
      if (best === undefined || (found.index ?? 0) >= best.at) {
        best = { at: found.index ?? 0, count: Number(found[1]) }
      }
    }
  }

  return best?.count
}

const PASSED = [/(\d+) (?:passed|passing)\b/g, /(?<![A-Za-z])pass (\d+)\b/g, /(\d+) pass\b/g]
const FAILED = [/(\d+) (?:failed|failing)\b/g, /(?<![A-Za-z])fail (\d+)\b/g, /(\d+) fail\b/g]

// The totals a test runner printed, or null when the output holds none.
export const parseTestRun = (output: string): { passed: number; failed: number } | null => {
  // Color codes sit between a number and its word in a colored summary.
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  const passed = lastCount(text, PASSED)
  const failed = lastCount(text, FAILED)

  return passed === undefined && failed === undefined ? null : { passed: passed ?? 0, failed: failed ?? 0 }
}

// Time left as m:ss, or h:mm:ss from an hour.
export const formatCountdown = (ms: number) => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  const hours = Math.floor(total / 3600)
  const rest = `${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`

  return hours > 0 ? `${hours}:${rest}` : rest.replace(/^0/, '')
}

// A row's plugin name may carry its marketplace: `name@market`.
const nameOf = (row: { plugin: string }) => row.plugin.split('@')[0]

// The rows of the band without the hidden plugins' rows, `first`'s in front and the others in order.
export const bandRows = <T extends { plugin: string }>(rows: readonly T[], first: string, hidden: string[]): T[] => {
  const shown = rows.filter(row => !hidden.includes(nameOf(row) ?? ''))

  return [...shown.filter(row => nameOf(row) === first), ...shown.filter(row => nameOf(row) !== first)]
}

// Physical memory in kB, and the processors' idle-time counter with its timestamp, both in 100 ns ticks.
type HostSample = { totalKb: number; freeKb: number; idle: number; stamp: number }

const isHostSample = ({ totalKb, freeKb, idle, stamp }: HostSample) =>
  [totalKb, freeKb, idle, stamp].every(Number.isFinite) &&
  totalKb > 0 &&
  freeKb >= 0 &&
  freeKb <= totalKb &&
  idle >= 0 &&
  stamp >= 0

// One line: total and available physical memory in bytes, the idle-time counter and its timestamp.
// The timestamp exceeds 2^53, but only differences of it are used and Number is precise enough for those.
export const parseHost = (stdout: string): HostSample | null => {
  const fields = stdout.trim().split(/\s+/)
  const [total = Number.NaN, free = Number.NaN, idle = Number.NaN, stamp = Number.NaN] = fields.map(Number)
  const sample = { totalKb: total / 1024, freeKb: free / 1024, idle, stamp }

  return fields.length === 4 && isHostSample(sample) ? sample : null
}

// A sample with the clock time it was taken at and the load it gave.
type StoredHost = HostSample & { at: number; cpu: number | null }

// The stored reading that sessions share, or null when the value is not one.
export const parseStoredHost = (value: unknown): StoredHost | null => {
  const held = (value ?? {}) as StoredHost
  const isLoad = held.cpu === null || (Number.isFinite(held.cpu) && held.cpu >= 0 && held.cpu <= 100)

  return Number.isFinite(held.at) && isLoad && isHostSample(held) ? held : null
}

// Five minutes in 100 ns ticks: against an older sample the load would average too long a time.
const MAX_SAMPLE_GAP = 3_000_000_000

// The average processor load between two samples, in percent; null without a usable earlier one.
export const loadBetween = (
  previous: Pick<HostSample, 'idle' | 'stamp'> | null | undefined,
  next: Pick<HostSample, 'idle' | 'stamp'>,
) => {
  const elapsed = previous ? next.stamp - previous.stamp : 0

  if (!previous || elapsed <= 0 || elapsed > MAX_SAMPLE_GAP) {
    return null
  }

  return Math.min(100, Math.max(0, 100 * (1 - (next.idle - previous.idle) / elapsed)))
}

const toGib = (kb: number) => Math.round(kb / 1_048_576)

// The band texts of a host reading: free before total memory, and no load text without a load.
export const formatHost = ({ totalKb, freeKb, cpu }: { totalKb: number; freeKb: number; cpu: number | null }) => ({
  memory: `${toGib(freeKb)}/${toGib(totalKb)} GB RAM`,
  cpu: cpu === null ? null : `CPU ${Math.round(cpu)}%`,
})
