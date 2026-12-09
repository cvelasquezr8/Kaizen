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

// With several items named in one prompt, the one named first wins.
export const idFromPrompt = (text: string, items: ItemTasksItem[]): string | undefined => {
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

export const summaryParts = (rows: ItemTasksRow[] | null, label = ''): Part[] => {
  if (rows === null) {
    return emptyParts(label)
  }

  const { base, done, percent, counts } = summarize(rows)
  const head = `${label === '' ? '' : `${label} · `}${done}/${base} done · ${percent}% ${bar(percent)}`

  return [{ text: head, isWarning: false }, ...countParts(counts)]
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
