import { expect, test } from 'claude-code/testing'

import {
  bandRows,
  formatCountdown,
  formatHost,
  groupRows,
  hostParts,
  idFromPrompt,
  idFromTitle,
  loadBetween,
  meter,
  pageCells,
  parseHost,
  parseItems,
  parseTable,
  parseTestRun,
  percentColor,
  pickItem,
  splitTask,
  strayRows,
  summarize,
  summaryParts,
} from './parse'

const LINES = [
  '# Status',
  '',
  'Some intro | with a pipe',
  '',
  '| Task | State | Validator | Detail | Updated |',
  '|---|---|---|---|---|',
  '| T0 backup | done | v0 | d0 | 2026-12-01 |',
  '| T1 parser 🆕 | pending (stack stopped for the pause) | v1 | d1 | 2026-12-02 |',
  '| T2 pane | In Progress | v2 | d2 | 2026-12-03 |',
  '| T3 ask | question | v3 | d3 | 2026-12-04 |',
  '| T4 live run | blocked (live run paused, X1) | v4 | d4 | 2026-12-05 |',
  '| T5 old | dropped (2026-12-08: replaced by Y2 ...) | v5 | d5 | 2026-12-06 |',
  '| T6 half | done (partial) | v6 | d6 | 2026-12-07 |',
  '| T7 odd | wip | v7 | d7 | 2026-12-08 |',
  '',
  '| Task | State |',
  '|---|---|',
  '| Later table | done |',
]

const LF = LINES.join('\n')
const CRLF = LINES.join('\r\n')

const row = (task: string, state: string, note = '') => ({
  task,
  state: state as never,
  note,
})

test('parse reads the first table, with LF and with CRLF', () => {
  const lf = parseTable(LF)
  expect(lf).toHaveLength(8)
  expect(parseTable(CRLF)).toEqual(lf)
  expect(lf[0]).toEqual(row('T0 backup', 'done'))
})

test('parse maps every state and keeps the note', () => {
  const rows = parseTable(LF)
  expect(rows.map(r => r.state)).toEqual([
    'done',
    'pending',
    'in progress',
    'question',
    'blocked',
    'dropped',
    'done',
    'other',
  ])
  expect(rows[1]?.note).toBe('stack stopped for the pause')
  expect(rows[4]?.note).toBe('live run paused, X1')
  expect(rows[5]?.note).toBe('2026-12-08: replaced by Y2 ...')
  expect(rows[6]?.note).toBe('partial')
  expect(rows[7]?.note).toBe('wip')
})

test('parse keeps the task cell word for word, marker included', () => {
  expect(parseTable(LF)[1]?.task).toBe('T1 parser 🆕')
  expect(parseTable('| Task | State |\n|---|---|\n|   spaced   task  | done |')[0]?.task).toBe(
    'spaced   task',
  )
})

test('parse skips the separator, even a spaced one', () => {
  const rows = parseTable('| Task | State |\n| --- | :---: |\n| A | done |')
  expect(rows).toEqual([row('A', 'done')])
})

test('parse stops at the first non-table line', () => {
  const rows = parseTable(LF)
  expect(rows.some(r => r.task === 'Later table')).toBe(false)
})

test('parse gives no rows without a Task and State table', () => {
  expect(parseTable('# nothing\n\n| Name | Value |\n|---|---|\n| a | b |')).toEqual([])
  expect(parseTable('')).toEqual([])
})

test('numbers: percent leaves dropped out of the base', () => {
  const sum = summarize(parseTable(LF))
  expect(sum.total).toBe(8)
  expect(sum.base).toBe(7)
  expect(sum.done).toBe(2)
  expect(sum.percent).toBe(29)
  expect(sum.counts['in progress']).toBe(1)
  expect(sum.counts.other).toBe(1)
})

test('numbers: all dropped gives 0%', () => {
  const sum = summarize([row('a', 'dropped'), row('b', 'dropped')])
  expect(sum.base).toBe(0)
  expect(sum.percent).toBe(0)
  expect(summarize([]).percent).toBe(0)
})

test('summary parts omit zero counts and flag question and blocked', () => {
  const rows = [
    ...Array.from({ length: 18 }, (_, i) => row(`d${i}`, 'done')),
    row('p1', 'in progress'),
    row('p2', 'in progress'),
    row('q', 'question'),
    row('b', 'blocked'),
    row('x', 'dropped'),
    ...Array.from({ length: 3 }, (_, i) => row(`w${i}`, 'pending')),
  ]
  const parts = summaryParts(rows, '101')
  expect(parts.map(p => p.text)).toEqual([
    '101 · 18/25 done · 72% ████████░░░',
    '2 in progress',
    '1 question',
    '1 blocked',
  ])
  expect(parts.map(p => p.isWarning)).toEqual([false, false, true, true])
  expect(summaryParts([row('a', 'done')], '')[0]?.text).toBe('1/1 done · 100% ███████████')
  expect(summaryParts([row('a', 'pending')], '101')).toHaveLength(1)
})

test('groups come in the fixed order with their rows, empty ones left out', () => {
  const groups = groupRows(parseTable(LF))
  expect(groups.map(g => g.title)).toEqual([
    'In progress',
    'Question',
    'Blocked',
    'Pending',
    'Other',
    'Done',
    'Dropped',
  ])
  expect(groups.find(g => g.title === 'Done')?.rows).toHaveLength(2)
  expect(groupRows([row('a', 'done')]).map(g => g.title)).toEqual(['Done'])
})

const ITEMS = parseItems([
  '101 - Sample Item (Phase A)',
  '102 - other-item',
  'items-resolved',
  '12 - short',
  'README.md',
])

test('items come from folders named NNN - Name only', () => {
  expect(ITEMS.map(i => i.id)).toEqual(['101', '102'])
  expect(ITEMS[0]).toEqual({
    id: '101',
    name: 'Sample Item (Phase A)',
    folder: '101 - Sample Item (Phase A)',
  })
})

test('a title gives the item when it starts with NNN and a dash or a space', () => {
  expect(idFromTitle('101 - Sample Item (Phase A)')).toBe('101')
  expect(idFromTitle('101 something')).toBe('101')
  expect(idFromTitle('T12 - docs - TERMINADO')).toBeUndefined()
  expect(idFromTitle('1101 - big')).toBeUndefined()
  expect(idFromTitle('101')).toBeUndefined()
  expect(idFromTitle('101 · T3/7 · x')).toBe('101')
  expect(idFromTitle('🧠 101 - Sample Item')).toBe('101')
  expect(idFromTitle('🤖 101 · T3/7 · Export API')).toBe('101')
  expect(idFromTitle('🤖 101 something')).toBe('101')
  expect(idFromTitle('🧠101 - x')).toBeUndefined()
  expect(idFromTitle('🎉 101 - x')).toBeUndefined()
  expect(idFromTitle('🧠 1101 - big')).toBeUndefined()
  expect(idFromTitle('🧠 🤖 101 - x')).toBeUndefined()
  expect(idFromTitle('🧠  101 - x')).toBeUndefined()
  expect(idFromTitle('🧠\t101 - x')).toBeUndefined()
  expect(idFromTitle('🧠\ufe0f 101 - x')).toBeUndefined()
  expect(idFromTitle('🧠 ')).toBeUndefined()
})

test('a prompt names an item by id or by name', () => {
  expect(idFromPrompt('retomá 101', ITEMS)).toBe('101')
  expect(idFromPrompt('1101', ITEMS)).toBeUndefined()
  expect(idFromPrompt('1011', ITEMS)).toBeUndefined()
  expect(idFromPrompt('work on OTHER-ITEM today', ITEMS)).toBe('102')
  expect(idFromPrompt('sample item (phase a) status', ITEMS)).toBe('101')
  expect(idFromPrompt('id 999', ITEMS)).toBeUndefined()
})

test('pin beats title beats prompt, and a missing folder falls through', () => {
  const by = { pin: '102', title: '101 - x', named: '101' }
  expect(pickItem(ITEMS, by)?.id).toBe('102')
  expect(pickItem(ITEMS, { ...by, pin: undefined })?.id).toBe('101')
  expect(pickItem(ITEMS, { title: 'T12 - docs', named: '102' })?.id).toBe('102')
  expect(pickItem(ITEMS, { pin: '999', title: '101 - x' })?.id).toBe('101')
  expect(pickItem(ITEMS, { title: 'T12 - docs', named: null })).toBeUndefined()
})

test('with no table the summary is 0/0, under the id when there is one', () => {
  expect(summaryParts(null, '').map(x => x.text)).toEqual(['0/0'])
  expect(summaryParts(null, '102').map(x => x.text)).toEqual(['102 · 0/0'])
})

test('cells split on any pipe, with or without spaces around it', () => {
  const rows = (text: string) => parseTable(`| Task | State |\n|---|---|\n${text}`)
  expect(rows('|A|done|')).toEqual([row('A', 'done')])
  expect(rows('| | done |')).toEqual([row('', 'done')])
  expect(rows('| T | pending | |')).toEqual([row('T', 'pending')])
  expect(rows('| T | pending | v | d | u |')).toEqual([row('T', 'pending')])
})

test('an escaped pipe stays inside its cell', () => {
  const slash = String.fromCharCode(92)
  const [first] = parseTable(`| Task | State |\n|---|---|\n| a ${slash}| b | pending |`)
  expect(first?.task).toBe(`a ${slash}| b`)
  expect(first?.state).toBe('pending')
})

test('with two items named, the one named first wins in either order', () => {
  expect(idFromPrompt('compare 102 with 101', ITEMS)).toBe('102')
  expect(idFromPrompt('compare 101 with 102', ITEMS)).toBe('101')
  expect(idFromPrompt('other-item then 101', ITEMS)).toBe('102')
  expect(idFromPrompt('101 then other-item', ITEMS)).toBe('101')
})

test('a test run is read from the usual summaries, the last count of each kind winning', () => {
  const runs: [string, { passed: number; failed: number } | null][] = [
    ['# tests 13\n# pass 13\n# fail 0\n', { passed: 13, failed: 0 }],
    ['ℹ pass 12\nℹ fail 1\n', { passed: 12, failed: 1 }],
    [' 53 pass\n 0 fail\nRan 53 tests across 2 files.', { passed: 53, failed: 0 }],
    ['Tests: 2 failed, 11 passed, 13 total', { passed: 11, failed: 2 }],
    ['Test Suites: 1 failed, 1 passed\nTests: 2 failed, 11 passed', { passed: 11, failed: 2 }],
    ['13 passed in 0.3s', { passed: 13, failed: 0 }],
    ['2 failed in 0.3s', { passed: 0, failed: 2 }],
    ['5 passing\n1 failing', { passed: 5, failed: 1 }],
    ['we will bypass 5 times and passed nothing', null],
    ['total 4 files', null],
    ['', null],
    [`Tests: ${String.fromCharCode(27)}[32m13${String.fromCharCode(27)}[39m passed, 13 total`, { passed: 13, failed: 0 }],
  ]
  for (const [text, want] of runs) expect(parseTestRun(text)).toEqual(want)
})

test('the cache countdown reads m:ss, and h:mm:ss from an hour', () => {
  expect(formatCountdown(252_000)).toBe('4:12')
  expect(formatCountdown(61_000)).toBe('1:01')
  expect(formatCountdown(1)).toBe('0:01')
  expect(formatCountdown(0)).toBe('0:00')
  expect(formatCountdown(-5_000)).toBe('0:00')
  expect(formatCountdown(3_600_000)).toBe('1:00:00')
  expect(formatCountdown(3_725_000)).toBe('1:02:05')
})

test('band rows drop the hidden plugins, put the first one in front and keep the rest in order', () => {
  const rows = ['ponytail', 'alpha', 'item-tasks', 'prompt-cache-control', 'beta', 'ponytail@market'].map(plugin => ({ plugin }))
  const names = (list: { plugin: string }[]) => list.map(r => r.plugin)
  expect(names(bandRows(rows, 'item-tasks', ['ponytail', 'prompt-cache-control']))).toEqual(['item-tasks', 'alpha', 'beta'])
  expect(names(bandRows(rows.slice(1, 2), 'item-tasks', ['ponytail']))).toEqual(['alpha'])
  expect(bandRows([], 'item-tasks', ['ponytail'])).toEqual([])
})

const BOARD_HEAD = ['| Task | State | Validator |', '|---|---|---|']
const taskRows = (count: number, state = 'done', from = 1) =>
  Array.from({ length: count }, (_, i) => `| T${from + i} task | ${state} | v |`)

test('ST.a rows above the title are strays, and the head of the summary stays the same', () => {
  const text = [...taskRows(28, 'done', 100), '# Status', '', ...BOARD_HEAD, ...taskRows(39)].join('\n')
  expect(strayRows(text)).toEqual({ count: 28, first: 1 })

  const rows = parseTable(text)
  const parts = summaryParts(rows, '001', 28)
  expect(rows).toHaveLength(39)
  expect(parts.at(-1)).toEqual({ text: '28 rows outside the table', isWarning: true })
  expect(parts.slice(0, -1)).toEqual(summaryParts(rows, '001'))
})

test('ST.b a blank line inside the table makes the rows after it strays', () => {
  const text = ['# Status', '', ...BOARD_HEAD, ...taskRows(2), '', ...taskRows(3, 'pending', 3)].join('\n')
  expect(strayRows(text)).toEqual({ count: 3, first: 8 })
  expect(parseTable(text)).toHaveLength(2)
})

test('ST.c every data row of a second task table is a stray', () => {
  const text = [...BOARD_HEAD, ...taskRows(2), '', '| Task | State |', '|---|---|', ...taskRows(3, 'pending', 3)].join('\r\n')
  expect(strayRows(text)).toEqual({ count: 3, first: 8 })
})

test('ST.d legend tables, fenced examples and prose with a pipe are not strays', () => {
  const text = [
    ...BOARD_HEAD,
    ...taskRows(2),
    '',
    '| Name | Value |',
    '|---|---|',
    '| Meaning | done |',
    '',
    'A note | with a pipe, done',
    '```',
    '| Task | State |',
    '|---|---|',
    '| Example | pending |',
    '| Loose | done |',
    '```',
  ].join('\n')
  expect(strayRows(text)).toEqual({ count: 0, first: 0 })
})

test('ST.e a clean board has no strays and keeps its summary parts', () => {
  const text = ['# Status', '', ...BOARD_HEAD, ...taskRows(3)].join('\n')
  const rows = parseTable(text)
  expect(strayRows(text)).toEqual({ count: 0, first: 0 })
  expect(strayRows('')).toEqual({ count: 0, first: 0 })
  expect(summaryParts(rows, '001', 0)).toEqual(summaryParts(rows, '001'))
  expect(summaryParts(rows, '001').map(p => p.text)).toEqual(['001 · 3/3 done · 100% ███████████'])
  expect(summaryParts(rows, '001', 1).at(-1)).toEqual({ text: '1 row outside the table', isWarning: true })
})

test('ST.f with no main table, headerless rows with a state word are strays', () => {
  const text = ['| A | Done (partial) |', '| B | In Progress |', '| C | pending (not now) |', '| D | wip |'].join('\n')
  expect(strayRows(text)).toEqual({ count: 3, first: 1 })
})

const MAIN = ['| Task | State |', '|---|---|', '| T1 | pending |', '']

test('ST.h fences follow CommonMark: the closing fence has the same character and at least the opening length', () => {
  const stray = (...tail: string[]) => strayRows([...MAIN, ...tail].join('\r\n'))
  expect(stray('````markdown', '```', '````', '', '| T2 | done |')).toEqual({ count: 1, first: 9 })
  expect(stray('```', '~~~', '```', '| T2 | done |')).toEqual({ count: 1, first: 8 })
  expect(stray('````', '```', '| T2 | done |', '````')).toEqual({ count: 0, first: 0 })
})

test('ST.i a header row needs a delimiter row of its width, and names and states ignore backticks and asterisks', () => {
  const stray = (...tail: string[]) => strayRows([...MAIN, ...tail].join('\r\n'))
  expect(stray('| Name | Value |', '|---|', '| T2 | done |')).toEqual({ count: 1, first: 7 })
  expect(stray('| **Task** | **State** |', '|---|---|', '| T2 | pending |')).toEqual({ count: 1, first: 7 })
  expect(stray('| T2 | **done** |')).toEqual({ count: 1, first: 5 })
})

// Harness blocks quote other items; same list as hooks/item-context/item-context.mjs.
const BLOCK_TAGS = ['system-reminder', 'side-sessions-event', 'cross-session-message', 'task-notification', 'teammate-message', 'ci-monitor-event', 'local-command-stdout']

test('ids and names inside any of the seven blocks name nothing', () => {
  for (const t of BLOCK_TAGS) {
    expect(idFromPrompt(`hi <${t}>quoted 101</${t}> bye`, ITEMS)).toBeUndefined()
    expect(idFromPrompt(`hi <${t}>quoted other-item</${t}> bye`, ITEMS)).toBeUndefined()
    expect(idFromPrompt(`hi <${t} from-name="102 - other-item">body</${t}> bye`, ITEMS)).toBeUndefined()
    expect(idFromPrompt(`hi\n<${t}>\nline one\nsee 101 here\n</${t}>\nbye`, ITEMS)).toBeUndefined()
  }
})

test('an unclosed block tag hides the rest of the prompt, the text before it still counts', () => {
  expect(idFromPrompt('status of 101 <system-reminder> then 102', ITEMS)).toBe('101')
  expect(idFromPrompt('look at <task-notification> 101 and other-item', ITEMS)).toBeUndefined()
})

test('removing a block never joins the text around it', () => {
  expect(idFromPrompt('1<system-reminder>x</system-reminder>01', ITEMS)).toBeUndefined()
  expect(idFromPrompt('10<system-reminder>x</system-reminder>1', ITEMS)).toBeUndefined()
  expect(idFromPrompt('other<system-reminder>x</system-reminder>-item', ITEMS)).toBeUndefined()
})

test('an unclosed block tag at the end gives the same answer as before', () => {
  expect(idFromPrompt('see 10<system-reminder>1 unclosed', ITEMS)).toBeUndefined()
  expect(idFromPrompt('see 101<system-reminder>unclosed', ITEMS)).toBe('101')
})

test('look-alike tags are not blocks', () => {
  expect(idFromPrompt('<system-reminderX>101</system-reminderX>', ITEMS)).toBe('101')
  expect(idFromPrompt('<SYSTEM-REMINDER>102</SYSTEM-REMINDER>', ITEMS)).toBe('102')
})

test('an item named outside the blocks is still found, the first named outside winning', () => {
  expect(idFromPrompt('<system-reminder>102</system-reminder> work on 101', ITEMS)).toBe('101')
  expect(idFromPrompt('<system-reminder>101</system-reminder> compare 102 with 101', ITEMS)).toBe('102')
  expect(idFromPrompt('work on 101 <system-reminder>102</system-reminder>', ITEMS)).toBe('101')
})

test('a prompt with no block gives the same answer as before', () => {
  expect(idFromPrompt('retomá 101', ITEMS)).toBe('101')
  expect(idFromPrompt('a < b and 1 > 0, then other-item', ITEMS)).toBe('102')
  expect(idFromPrompt('a </system-reminder> stray close, 102', ITEMS)).toBe('102')
  expect(idFromPrompt('no item here', ITEMS)).toBeUndefined()
})

test('parseHost reads memory in kB, the processor times and the probe time from one line', () => {
  const line = '33972215808 10617225216 374919872 704198678 1766500000000'
  const sample = { totalKb: 33175992, freeKb: 10368384, idle: 374919872, ticks: 704198678, at: 1766500000000 }

  expect(parseHost(line)).toEqual(sample)
  expect(parseHost(`  ${line} \r\n`)).toEqual(sample)
  expect(parseHost('2048 0 0 0 1')).toEqual({ totalKb: 2, freeKb: 0, idle: 0, ticks: 0, at: 1 })
})

test('parseHost reads numbers that a forced-color console wraps in color codes', () => {
  const colored = [2048, 1024, 5, 6, 7].map(value => `\x1b[33m${value}\x1b[39m`).join(' ')

  expect(parseHost(`${colored}\n`)).toEqual({ totalKb: 2, freeKb: 1, idle: 5, ticks: 6, at: 7 })
})

test('parseHost rejects an impossible or unreadable line', () => {
  const bad = [
    '',
    '  \r\n',
    'node: bad option: -e',
    'a b c d e',
    '2048 1024 5 6',
    '2048 1024 5 6 7 8',
    '2048 4096 5 6 7',
    '0 0 5 6 7',
    '2048 -1 5 6 7',
    '2048 1024 -1 6 7',
    '2048 1024 5 -6 7',
    '2048 1024 x 6 7',
    '2048 1024 12,5 6 7',
    '2048 1024 5 Infinity 7',
    '2048 1024 5 6 0',
    '2048 1024 5 6 -7',
    '2048 1024 5 6 x',
    '2048 1024 5 6 Infinity',
  ]

  for (const line of bad) {
    expect(parseHost(line)).toBeNull()
  }
})

const BEFORE = { idle: 1_000_000, ticks: 4_000_000, at: 5_000 }

// The sample `ms` later by the clock: `ticks` of processor time later, `idle` of them spent idle.
const later = (ticks: number, idle: number, ms = 10_000) => ({
  idle: BEFORE.idle + idle,
  ticks: BEFORE.ticks + ticks,
  at: BEFORE.at + ms,
})

test('loadBetween is the share of the processor time between two samples that was not idle', () => {
  expect(loadBetween(BEFORE, later(80_000, 60_000))).toBe(25)
})

test('loadBetween has no load without a recent earlier sample from the same counters', () => {
  expect(loadBetween(undefined, BEFORE)).toBeNull()
  expect(loadBetween(BEFORE, later(0, 0))).toBeNull()
  expect(loadBetween(BEFORE, later(-80_000, 0))).toBeNull()
  expect(loadBetween(BEFORE, later(80_000, -1))).toBeNull()
  expect(loadBetween(BEFORE, later(80_000, 60_000, 60_000))).toBe(25)
  expect(loadBetween(BEFORE, later(80_000, 60_000, 60_001))).toBeNull()
})

test('loadBetween stays within 0 and 100', () => {
  expect(loadBetween(BEFORE, later(80_000, 90_000))).toBe(0)
  expect(loadBetween(BEFORE, later(80_000, 0))).toBe(100)
})

test('formatHost shows free and total memory in whole GiB and the load in whole percent', () => {
  expect(formatHost({ totalKb: 33175992, freeKb: 18874368, cpu: 12.4 })).toEqual({
    memory: '18/32 GB RAM',
    cpu: 'CPU 12%',
  })
  expect(formatHost({ totalKb: 16777216, freeKb: 0, cpu: 12.5 })).toEqual({ memory: '0/16 GB RAM', cpu: 'CPU 13%' })
  expect(formatHost({ totalKb: 16777216, freeKb: 1572864, cpu: null })).toEqual({ memory: '2/16 GB RAM', cpu: null })
})

test('splitTask takes the new mark and the short code off a task', () => {
  expect(splitTask('🆕 ZED42 Sort the shelf')).toEqual({ isNew: true, id: 'ZED42', name: 'Sort the shelf' })
  expect(splitTask('Q7a Paint the fence')).toEqual({ isNew: false, id: 'Q7a', name: 'Paint the fence' })
  expect(splitTask('XY3-Z x y')).toEqual({ isNew: false, id: 'XY3-Z', name: 'x y' })
  expect(splitTask('🆕 better search')).toEqual({ isNew: true, id: '', name: 'better search' })
  // Only a leading mark counts.
  expect(splitTask('T1 parser 🆕')).toEqual({ isNew: false, id: 'T1', name: 'parser 🆕' })
})

test('splitTask leaves a task with no code as it is', () => {
  for (const task of ['Phase 0 notes', 'A backup', 'ZED', 'ZED123456 too long', 'ab1 lower start']) {
    expect(splitTask(task)).toEqual({ isNew: false, id: '', name: task })
  }
})

test('pageCells shows every page while there are 7 or fewer', () => {
  expect(pageCells(1, 0)).toEqual([0])
  for (const current of [0, 3, 6]) {
    expect(pageCells(7, current)).toEqual([0, 1, 2, 3, 4, 5, 6])
  }
})

test('pageCells keeps the ends, the current page and its neighbors, with null where two pages or more are skipped', () => {
  expect(pageCells(8, 0)).toEqual([0, 1, null, 7])
  expect(pageCells(8, 2)).toEqual([0, 1, 2, 3, null, 7])
  expect(pageCells(8, 3)).toEqual([0, 1, 2, 3, 4, null, 7])
  expect(pageCells(8, 4)).toEqual([0, null, 3, 4, 5, 6, 7])
  expect(pageCells(9, 4)).toEqual([0, null, 3, 4, 5, null, 8])
  expect(pageCells(8, 7)).toEqual([0, null, 6, 7])
  expect(pageCells(37, 0)).toEqual([0, 1, null, 36])
  expect(pageCells(37, 18)).toEqual([0, null, 17, 18, 19, null, 36])
  expect(pageCells(37, 36)).toEqual([0, null, 35, 36])
})

test('hostParts shows free and total memory in whole GiB, colored by how much is free', () => {
  const GIB = 1_048_576

  expect(hostParts({ totalKb: 33175992, freeKb: 18874368 })).toEqual({ memory: '18 / 32 GB', color: '#4ADE80' })
  expect(hostParts({ totalKb: 16777216, freeKb: 1572864 })).toEqual({ memory: '2 / 16 GB', color: '#F87171' })
  // Red up to 6 GiB free, yellow up to 12, green above, by the rounded figure shown.
  expect([0, 6, 7, 12, 13].map(free => hostParts({ totalKb: 32 * GIB, freeKb: free * GIB }).color)).toEqual([
    '#F87171',
    '#F87171',
    '#FACC15',
    '#FACC15',
    '#4ADE80',
  ])
})

test('hostParts colors by the figure shown, not by the exact free memory', () => {
  const GIB = 1_048_576
  const shown = (free: number) => hostParts({ totalKb: 32 * GIB, freeKb: free * GIB })

  expect(shown(6.4)).toEqual({ memory: '6 / 32 GB', color: '#F87171' })
  expect(shown(12.4)).toEqual({ memory: '12 / 32 GB', color: '#FACC15' })
})

test('meter counts the rows and reads all zeros without a table', () => {
  const none = { 'done': 0, 'pending': 0, 'in progress': 0, 'question': 0, 'blocked': 0, 'dropped': 0, 'other': 0 }

  expect(meter(null)).toEqual({ done: 0, base: 0, percent: 0, counts: none })
  expect(meter(parseTable(LF))).toEqual({
    done: 2,
    base: 7,
    percent: 29,
    counts: { ...none, 'done': 2, 'pending': 1, 'in progress': 1, 'question': 1, 'blocked': 1, 'dropped': 1, 'other': 1 },
  })
})

test('splitTask takes a code only when it holds a digit', () => {
  for (const task of ['Go live', 'Do x', 'API docs', 'README update', 'ZED x', 'B12']) {
    expect(splitTask(task)).toEqual({ isNew: false, id: '', name: task })
  }
  expect(splitTask('K9 thing')).toEqual({ isNew: false, id: 'K9', name: 'thing' })
})

test('splitTask stays quick on a long run of blanks', () => {
  const task = `R1${' '.repeat(100_000)}x\u2028y`
  const started = Date.now()
  const split = splitTask(task)

  expect(Date.now() - started).toBeLessThan(200)
  expect(split).toEqual({ isNew: false, id: 'R1', name: 'x\u2028y' })
})

test('the percent is white under half, yellow from half and green from three quarters', () => {
  expect([0, 49].map(percentColor)).toEqual(['#FFFFFF', '#FFFFFF'])
  expect([50, 74].map(percentColor)).toEqual(['#FACC15', '#FACC15'])
  expect([75, 84, 100].map(percentColor)).toEqual(['#4ADE80', '#4ADE80', '#4ADE80'])
})
