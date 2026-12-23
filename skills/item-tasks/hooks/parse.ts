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

// The color of the done percent: plain under half, yellow from half, and from three quarters the green of a clean test run.
export const percentColor = (percent: number) => (percent >= 75 ? '#4ADE80' : percent >= 50 ? '#FACC15' : '#FFFFFF')

// The counts the drawn meters need, all zero when there is no table to read.
export const meter = (rows: ItemTasksRow[] | null) => {
  const { done, base, percent, counts } = summarize(rows ?? [])

  return { done, base, percent, counts }
}

// A short code such as `A1`, `ZED42` or `XY3-Z`: two to eight characters, a capital first, a digit among
// them and at most one small letter at the end. The digit keeps an ordinary first word from being one.
const TASK_ID = /^(?=.{2,8}$)[A-Z][A-Z0-9-]*\d[A-Z0-9-]*[a-z]?$/

// A task cell may open with a new mark and a short code: the pane draws each in its own column.
export const splitTask = (task: string) => {
  const isNew = task.startsWith('🆕')
  const text = isNew ? task.replace(/^🆕\s*/u, '') : task
  // Cut at the first blank: one pattern over the whole cell backtracks for seconds on a long run of blanks.
  const at = text.search(/\s/)
  const id = at < 0 ? '' : text.slice(0, at)
  const name = text.slice(id.length).trimStart()

  return name !== '' && TASK_ID.test(id) ? { isNew, id, name } : { isNew, id: '', name: text }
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
  /^(?:(?:🧠|🤖) )?(\d{3})(?: - | )/u.exec(title.trim())?.[1]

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

export const strayText = (strays: number) => `${strays} row${strays === 1 ? '' : 's'} outside the table`

export const summaryParts = (rows: ItemTasksRow[] | null, label = '', strays = 0): Part[] => {
  if (rows === null) {
    return emptyParts(label)
  }

  const { base, done, percent, counts } = summarize(rows)
  const head = `${label === '' ? '' : `${label} · `}${done}/${base} done · ${percent}% ${bar(percent)}`

  const stray = { text: strayText(strays), isWarning: true }

  return [{ text: head, isWarning: false }, ...countParts(counts), ...(strays > 0 ? [stray] : [])]
}

export const groupRows = (rows: ItemTasksRow[]): { title: string; rows: ItemTasksRow[] }[] =>
  GROUPS.map(([state, title]) => ({ title, rows: rows.filter(row => row.state === state) })).filter(
    group => group.rows.length > 0,
  )

// The page numbers the pager shows at most before it skips some.
const PAGER_CELLS = 7

// The pages a pager shows, from 0: all of them while they fit, else the first, the last, and the current one with
// its neighbors, with null where two pages or more are skipped. A single one is shown: the dots would take its place.
export const pageCells = (pages: number, current: number): (number | null)[] => {
  const all = Array.from({ length: pages }, (_, at) => at)

  if (pages <= PAGER_CELLS) {
    return all
  }

  const kept = all.filter(at => at === 0 || at === pages - 1 || Math.abs(at - current) <= 1)

  return kept.flatMap((at, index) => {
    const skipped = index === 0 ? 0 : at - (kept[index - 1] ?? 0) - 1

    return skipped > 1 ? [null, at] : skipped === 1 ? [at - 1, at] : [at]
  })
}

// The first `max` code units of a text, one fewer rather than half of a character that takes two.
export const cutAt = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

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

const withoutColors = (output: string) => output.replace(/\x1b\[[0-9;]*m/g, '')

const PASSED = [/(\d+) (?:passed|passing)\b/g, /(?<![A-Za-z])pass (\d+)\b/g, /(\d+) pass\b/g]
const FAILED = [/(\d+) (?:failed|failing)\b/g, /(?<![A-Za-z])fail (\d+)\b/g, /(\d+) fail\b/g]

// The totals a test runner printed, or null when the output holds none.
export const parseTestRun = (output: string): { passed: number; failed: number } | null => {
  // Color codes sit between a number and its word in a colored summary.
  const text = withoutColors(output)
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

// Physical memory in kB, the idle and total processor time in milliseconds summed over the processors,
// and when the probe read them, in milliseconds by its own clock.
export type HostSample = { totalKb: number; freeKb: number; idle: number; ticks: number; at: number }

// One line: total and free physical memory in bytes, the idle and the total processor time, then the
// probe's time. A console that forces color wraps each number in color codes.
export const parseHost = (stdout: string): HostSample | null => {
  const fields = withoutColors(stdout).trim().split(/\s+/)
  const [total = Number.NaN, free = Number.NaN, idle = Number.NaN, ticks = Number.NaN, at = Number.NaN] =
    fields.map(Number)
  const sample = { totalKb: total / 1024, freeKb: free / 1024, idle, ticks, at }
  const isWhole = fields.length === 5 && Object.values(sample).every(Number.isFinite)
  const isMemory = sample.totalKb > 0 && sample.freeKb >= 0 && sample.freeKb <= sample.totalKb

  return isWhole && isMemory && idle >= 0 && ticks >= 0 && at > 0 ? sample : null
}

// The part of a sample that the load is counted from.
type HostTimes = Pick<HostSample, 'idle' | 'ticks' | 'at'>

// Against an older sample the load would average too long a time: a sleep, a run of failures.
const HOST_MAX_GAP_MS = 60_000

// The processor load between two samples, in percent. Null without a recent earlier sample, or when
// the idle time went back: the counters restarted.
export const loadBetween = (previous: HostTimes | null | undefined, next: HostTimes) => {
  if (!previous || next.at - previous.at > HOST_MAX_GAP_MS) {
    return null
  }

  const ticks = next.ticks - previous.ticks
  const idle = next.idle - previous.idle

  return ticks <= 0 || idle < 0 ? null : Math.min(100, Math.max(0, 100 * (1 - idle / ticks)))
}

const toGib = (kb: number) => Math.round(kb / 1_048_576)

// The band texts of a host reading: free before total memory, and no load text without a load.
export const formatHost = ({ totalKb, freeKb, cpu }: { totalKb: number; freeKb: number; cpu: number | null }) => ({
  memory: `${toGib(freeKb)}/${toGib(totalKb)} GB RAM`,
  cpu: cpu === null ? null : `CPU ${Math.round(cpu)}%`,
})

// The memory of the same reading as a value beside its picture, in the same order and rounding. Its color says how
// much is free, by the figure shown: red up to 6 GiB, yellow up to 12, green above.
export const hostParts = ({ totalKb, freeKb }: { totalKb: number; freeKb: number }) => {
  const free = toGib(freeKb)

  return {
    memory: `${free} / ${toGib(totalKb)} GB`,
    color: free <= 6 ? '#F87171' : free <= 12 ? '#FACC15' : '#4ADE80',
  }
}
